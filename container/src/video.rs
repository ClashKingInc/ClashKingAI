//! Multi-frame hero-erasure + visibility-weighted consensus fusion for `images_base64` / videos.
//!
//! Mirrors `src/predict_video.py` while eliminating redundant detector re-runs by caching each
//! frame's overview backbone feature maps (`CachedOverviewFeatures`) from the initial pass.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::{Rgb, RgbImage};

use crate::geometry::{compute_sprite_occlusion_grid, warp_frame_to_reference_lattice};
use crate::layout_solver::{
    batched_nms, decode_wall_grid, percentile, round_n, AttrValue, BuildingOut, Lattice,
    SuperchargeOut,
};
use crate::pipeline::{CachedOverviewFeatures, ParseOptions, ParseResult, ParserPipeline, SceneryOut};
use crate::schema::{footprint_tiles, is_defense_family, HALF_GRID, PLAYABLE_GRID_SIZE};
use crate::stitch::{is_clash_hud_pixel, stitch_frames_to_mosaic, FrameTransform, StitchResult};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Extract up to `num_frames` evenly spaced RGB frames from the first `max_seconds` of an
/// `.mp4`, `.mov`, or `.webm` video using `ffprobe` + `ffmpeg`.
pub fn sample_video_frames(
    video_bytes: &[u8],
    ext: &str,
    max_seconds: f64,
    num_frames: usize,
) -> Result<(Vec<RgbImage>, serde_json::Value)> {
    let clean_ext = match ext.trim().to_ascii_lowercase().trim_start_matches('.') {
        "mp4" => "mp4",
        "mov" => "mov",
        "webm" => "webm",
        other => bail!("Unsupported video_ext: {other}"),
    };
    let n_pick = num_frames.clamp(2, 16);
    let max_s = max_seconds.clamp(1.0, 15.0);

    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ck_video_{}_{}", std::process::id(), seq));
    std::fs::create_dir_all(&dir)?;
    let _guard = TempDirGuard(dir.clone());

    let vpath = dir.join(format!("input.{clean_ext}"));
    std::fs::write(&vpath, video_bytes)?;

    // Probe duration via ffprobe (best effort; fallback to max_s)
    let duration_s = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ])
        .arg(&vpath)
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.05)
        .unwrap_or(max_s);

    let use_s = duration_s.min(max_s);
    let fps_filter = format!("fps={:.4}", (n_pick as f64) / use_s.max(0.25));
    let out_pattern = dir.join("frame_%03d.png");
    // These PNGs only live long enough to load the sampled pixels. Low
    // compression keeps extraction fast while preserving those pixels exactly.
    let png_options = ["-compression_level", "1", "-pred", "sub"];

    let status = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y", "-i"])
        .arg(&vpath)
        .args(["-t", &format!("{use_s:.3}"), "-vf", &fps_filter, "-frames:v", &n_pick.to_string()])
        .args(png_options)
        .arg(&out_pattern)
        .status()
        .context("Failed to execute ffmpeg")?;

    if !status.success() {
        bail!("ffmpeg could not decode video payload");
    }

    let mut frame_paths: Vec<PathBuf> = std::fs::read_dir(&dir)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("frame_") && n.ends_with(".png"))
        })
        .collect();
    frame_paths.sort();

    // Fallback for ultra-short clips where fps filter emitted 0 frames
    if frame_paths.is_empty() {
        let fb_status = Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-y", "-i"])
            .arg(&vpath)
            .args(["-frames:v", &n_pick.to_string()])
            .args(png_options)
            .arg(&out_pattern)
            .status()
            .context("Failed to execute ffmpeg fallback")?;
        if !fb_status.success() {
            bail!("No readable video frames found");
        }
        frame_paths = std::fs::read_dir(&dir)?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("frame_") && n.ends_with(".png"))
            })
            .collect();
        frame_paths.sort();
    }

    if frame_paths.is_empty() {
        bail!("No readable video frames found");
    }

    let mut frames = Vec::with_capacity(frame_paths.len());
    for fp in &frame_paths {
        let img = image::open(fp)
            .with_context(|| format!("Failed to decode extracted frame {}", fp.display()))?
            .to_rgb8();
        frames.push(img);
    }

    let meta = serde_json::json!({
        "source": "video",
        "duration_s": round_n(duration_s, 2),
        "used_seconds": round_n(use_s, 2),
        "sampled_frames": frames.len(),
    });
    Ok((frames, meta))
}

fn preview_jpeg(image: &RgbImage, include_source: bool) -> Result<Option<String>> {
    if !include_source {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 88).encode_image(image)?;
    Ok(Some(STANDARD.encode(bytes)))
}

fn score_video_scenery(
    pipe: &mut ParserPipeline,
    frames: &[RgbImage],
    reference: Option<&RgbImage>,
    reference_weight: f64,
) -> Result<SceneryOut> {
    let step = (frames.len() / 5).max(1);
    let images: Vec<_> = reference
        .into_iter()
        .chain(frames.iter().step_by(step).take(5))
        .collect();
    let (scenery, foundation) = pipe.predict_scenery_probs(&images)?;
    let mut scenery_avg = vec![0.0; scenery[0].len()];
    let mut foundation_avg = vec![0.0; foundation[0].len()];
    let mut total_weight = 0.0;
    for (index, (scenery_probs, foundation_probs)) in scenery.iter().zip(&foundation).enumerate() {
        let weight = if reference.is_some() && index == 0 { reference_weight } else { 1.0 };
        total_weight += weight;
        for (value, prob) in scenery_avg.iter_mut().zip(scenery_probs) {
            *value += weight * prob;
        }
        for (value, prob) in foundation_avg.iter_mut().zip(foundation_probs) {
            *value += weight * prob;
        }
    }
    for value in scenery_avg.iter_mut().chain(&mut foundation_avg) {
        *value /= total_weight;
    }
    Ok(pipe.decode_scenery_probs(&scenery_avg, &foundation_avg, 5))
}

/// Crop the HUD-cleaned, border-clamped panoramic mosaic tightly around the base lattice at
/// standard 4:3 isometric framing (`±half_span` axial steps), trimming off outer HUD wings
/// (`War win bonus`, `War Map`, `Replay`, `Attack!`) that otherwise collapse scenery confidence.
fn build_scenery_mosaic_crop(mosaic: &RgbImage, lattice: &Lattice, half_span: f64) -> RgbImage {
    let (mw, mh) = mosaic.dimensions();
    let [ox, oy] = lattice.origin;
    let [sx, sy] = lattice.axial_step_pixels;
    let half_w = half_span * sx.abs();
    let half_h = half_span * sy.abs();
    let x0 = (ox - half_w).floor().clamp(0.0, (mw.saturating_sub(1)) as f64) as u32;
    let y0 = (oy - half_h).floor().clamp(0.0, (mh.saturating_sub(1)) as f64) as u32;
    let x1 = (ox + half_w).ceil().clamp((x0 + 1) as f64, mw as f64) as u32;
    let y1 = (oy + half_h).ceil().clamp((y0 + 1) as f64, mh as f64) as u32;
    let cw = x1.saturating_sub(x0);
    let ch = y1.saturating_sub(y0);
    if cw < 64 || ch < 64 {
        return mosaic.clone();
    }
    image::imageops::crop_imm(mosaic, x0, y0, cw, ch).to_image()
}

/// Score scenery on two HUD-trimmed 4:3 crops of the stitched mosaic (`±40` and `±45` axial steps)
/// in a single batched pass (~25ms). Avoids feeding ultrawide phone strips with fixed HUD buttons
/// on all four corners, which drag `SceneryClassifierNet` down to near-uniform probabilities.
fn score_stitched_scenery(
    pipe: &mut ParserPipeline,
    mosaic: &RgbImage,
    lattice: &Lattice,
) -> Result<SceneryOut> {
    let tight = build_scenery_mosaic_crop(mosaic, lattice, 41.0);
    let wide = build_scenery_mosaic_crop(mosaic, lattice, 46.0);
    let (scenery, foundation) = pipe.predict_scenery_probs(&[&tight, &wide])?;
    let mut scenery_avg = vec![0.0; scenery[0].len()];
    let mut foundation_avg = vec![0.0; foundation[0].len()];
    let weights = [0.6, 0.4];
    for (w, (sp, fp)) in weights.iter().zip(scenery.iter().zip(&foundation)) {
        for (dst, &p) in scenery_avg.iter_mut().zip(sp) {
            *dst += w * p;
        }
        for (dst, &p) in foundation_avg.iter_mut().zip(fp) {
            *dst += w * p;
        }
    }
    Ok(pipe.decode_scenery_probs(&scenery_avg, &foundation_avg, 5))
}

/// Select up to `max_count` crisp, spatially diverse registered frame slots (indices into
/// `stitched.frame_indices` / `stitched.transforms`).
///
/// For panning clips this greedily maximizes world-center spread weighted by Laplacian sharpness
/// and zoom resolution so every quadrant gets clean non-HUD coverage. For stationary clips it
/// picks the sharpest frame in evenly spaced time buckets so flying heroes move between samples.
fn pick_diverse_frames(
    frames: &[RgbImage],
    stitched: &StitchResult,
    max_count: usize,
) -> Vec<usize> {
    let n = stitched.frame_indices.len().min(stitched.transforms.len());
    if n <= max_count {
        return (0..n).collect();
    }
    let max_sharp = stitched
        .frame_sharpness
        .iter()
        .copied()
        .fold(0.0_f64, f64::max)
        .max(1e-6);
    let min_scale = stitched
        .transforms
        .iter()
        .map(|tf| tf.scale)
        .fold(f64::INFINITY, f64::min)
        .max(1e-3);
    // Higher quality = sharper AND closer to the tightest (most zoomed-in) scale.
    let quality: Vec<f64> = (0..n)
        .map(|slot| {
            let s_norm = (stitched.frame_sharpness[slot] / max_sharp).clamp(0.0, 1.0);
            let z_norm = (min_scale / stitched.transforms[slot].scale.max(1e-3)).clamp(0.0, 1.0);
            0.5 * s_norm + 0.5 * z_norm
        })
        .collect();

    if !stitched.is_panning {
        let mut picked = Vec::with_capacity(max_count);
        for b in 0..max_count {
            let lo = (b * n) / max_count;
            let hi = (((b + 1) * n) / max_count).max(lo + 1).min(n);
            let best = (lo..hi)
                .max_by(|&a, &c| quality[a].total_cmp(&quality[c]))
                .unwrap_or(lo);
            picked.push(best);
        }
        picked.sort_unstable();
        picked.dedup();
        return picked;
    }

    let centers: Vec<[f64; 2]> = stitched
        .frame_indices
        .iter()
        .zip(&stitched.transforms)
        .map(|(&fi, tf)| {
            let (fw, fh) = frames[fi].dimensions();
            [
                tf.tx + 0.5 * tf.scale * (fw as f64),
                tf.ty + 0.5 * tf.scale * (fh as f64),
            ]
        })
        .collect();

    // Seed with the highest-quality frame in the opening half so a zoomed-in frame is preferred.
    let seed = (0..n)
        .max_by(|&a, &b| quality[a].total_cmp(&quality[b]))
        .unwrap_or(0);
    let mut picked = Vec::with_capacity(max_count);
    picked.push(seed);

    while picked.len() < max_count {
        let mut best_i = None;
        let mut best_score = -1.0_f64;
        for i in 0..n {
            if picked.contains(&i) {
                continue;
            }
            let min_dist = picked
                .iter()
                .map(|&j| (centers[i][0] - centers[j][0]).hypot(centers[i][1] - centers[j][1]))
                .fold(f64::INFINITY, f64::min);
            let score = min_dist * (0.55 + 0.45 * quality[i]);
            if score > best_score {
                best_score = score;
                best_i = Some(i);
            }
        }
        if let Some(i) = best_i {
            picked.push(i);
        } else {
            break;
        }
    }
    picked.sort_unstable();
    picked
}

#[inline]
fn mosaic_to_frame(stitched: &StitchResult, tf: &FrameTransform, [x, y]: [f64; 2]) -> [f64; 2] {
    [
        (x / stitched.out_scale + stitched.world_origin[0] - tf.tx) / tf.scale,
        (y / stitched.out_scale + stitched.world_origin[1] - tf.ty) / tf.scale,
    ]
}

#[inline]
fn frame_to_mosaic(stitched: &StitchResult, tf: &FrameTransform, x: f64, y: f64) -> [f64; 2] {
    [
        (tf.tx + x * tf.scale - stitched.world_origin[0]) * stitched.out_scale,
        (tf.ty + y * tf.scale - stitched.world_origin[1]) * stitched.out_scale,
    ]
}

/// Project a raw-frame detection directly onto the finalized mosaic lattice so partial-frame
/// border shifts in `solve_layout` can never misalign or drop raw-frame votes.
fn project_detection_to_mosaic(
    mut b: BuildingOut,
    frame_wh: (u32, u32),
    stitched: &StitchResult,
    tf: &FrameTransform,
    lattice: &Lattice,
) -> Option<([i32; 2], bool, BuildingOut)> {
    let (fw, fh) = (frame_wh.0 as f64, frame_wh.1 as f64);
    let [bx, by] = b.position_pixels;
    if bx < 8.0 || bx > fw - 8.0 || by < 8.0 || by > fh - 8.0 {
        return None;
    }
    let in_hud = is_clash_hud_pixel(bx, by, fw, fh);

    let [mx, my] = frame_to_mosaic(stitched, tf, bx, by);
    let [ox, oy] = lattice.origin;
    let [sx, sy] = lattice.axial_step_pixels;
    if sx.abs() < 1e-6 || sy.abs() < 1e-6 {
        return None;
    }
    let du_mv = (mx - ox) / sx;
    let su_pv = (my - oy) / sy;
    let u_center = 0.5 * (du_mv + su_pv);
    let v_center = 0.5 * (su_pv - du_mv);

    let fp = b.footprint_tiles as f64;
    let u0 = (u_center + (HALF_GRID as f64) - 0.5 * fp).round() as i32;
    let v0 = (v_center + (HALF_GRID as f64) - 0.5 * fp).round() as i32;
    let g = PLAYABLE_GRID_SIZE as i32;
    if fp > 0.0 && (u0 < 0 || v0 < 0 || u0 + (b.footprint_tiles as i32) > g || v0 + (b.footprint_tiles as i32) > g) {
        return None;
    }
    let snap_u = (u0 as f64) - (HALF_GRID as f64) + 0.5 * fp;
    let snap_v = (v0 as f64) - (HALF_GRID as f64) + 0.5 * fp;
    let snap_err = (u_center - snap_u).abs().max((v_center - snap_v).abs());
    if snap_err > 0.48 {
        return None;
    }

    let [x1, y1, x2, y2] = b.bbox_xyxy;
    let [left, top] = frame_to_mosaic(stitched, tf, x1, y1);
    let [right, bottom] = frame_to_mosaic(stitched, tf, x2, y2);
    b.bbox_xyxy = [round_n(left, 1), round_n(top, 1), round_n(right, 1), round_n(bottom, 1)];
    b.grid_top_left = Some([u0, v0]);
    b.grid_center = Some([snap_u, snap_v]);
    b.position_pixels = [
        round_n(ox + sx * (snap_u - snap_v), 1),
        round_n(oy + sy * (snap_u + snap_v), 1),
    ];
    Some(([u0, v0], in_hud, b))
}

#[derive(Clone)]
struct AttrObs {
    weight: f64,
    in_hud: bool,
    building: BuildingOut,
}

/// Vote every building attribute across the stitched mosaic read and aligned raw-frame reads.
///
/// A high-confidence 5-tile mosaic read keeps strong weight so lower-resolution 1-tile overview
/// reads cannot overturn it, while an uncertain/None mosaic attribute yields cleanly to consistent
/// raw frames or targeted zoomed raw crops.
fn vote_building_attributes(mosaic_b: &BuildingOut, raw_obs: &[AttrObs]) -> BTreeMap<String, AttrValue> {
    let has_clean = raw_obs.iter().any(|o| !o.in_hud);
    let active: Vec<&AttrObs> = raw_obs
        .iter()
        .filter(|o| !has_clean || !o.in_hud)
        .collect();
    if active.is_empty() {
        return mosaic_b.attributes.clone();
    }

    let mut attr_keys: HashSet<String> = mosaic_b.attributes.keys().cloned().collect();
    for o in &active {
        for k in o.building.attributes.keys() {
            attr_keys.insert(k.clone());
        }
    }

    let mut fused_attrs = BTreeMap::new();
    for ak in attr_keys {
        let mut val_weights: HashMap<String, (serde_json::Value, f64, f64)> = HashMap::new();
        let mut tot_w = 0.0_f64;

        if let Some(ad) = mosaic_b.attributes.get(&ak) {
            let cand = ad.value.as_ref().unwrap_or(&ad.candidate);
            let key_s = cand.to_string();
            // Confident mosaic reads (5-tile zoomed) get 2.0x; uncertain/None reads get 0.75x
            // so clean raw frames can rescue blurred or hero-occluded attributes.
            let base_w = if ad.value.is_some() && ad.score >= 0.60 {
                2.0
            } else if ad.value.is_some() {
                1.2
            } else {
                0.75
            };
            let w = base_w * (0.2 + 0.8 * mosaic_b.visibility_est) * ad.score;
            tot_w += w;
            let entry = val_weights
                .entry(key_s)
                .or_insert_with(|| (cand.clone(), 0.0, 0.0));
            entry.1 += w;
            entry.2 = entry.2.max(ad.score);
        }

        for o in &active {
            let Some(ad) = o.building.attributes.get(&ak) else {
                continue;
            };
            let cand = ad.value.as_ref().unwrap_or(&ad.candidate);
            let key_s = cand.to_string();
            let w = o.weight * (0.2 + 0.8 * o.building.visibility_est) * ad.score;
            tot_w += w;
            let entry = val_weights
                .entry(key_s)
                .or_insert_with(|| (cand.clone(), 0.0, 0.0));
            entry.1 += w;
            entry.2 = entry.2.max(ad.score);
        }

        if let Some((_, (win_val, win_w, best_sc))) = val_weights
            .into_iter()
            .max_by(|a, b| a.1 .1.total_cmp(&b.1 .1))
        {
            let cons_sc =
                round_n((0.5 * best_sc + 0.5 * (win_w / tot_w.max(1e-6))).min(0.9999), 4);
            fused_attrs.insert(
                ak,
                AttrValue {
                    value: if cons_sc >= 0.42 { Some(win_val.clone()) } else { None },
                    candidate: win_val,
                    score: cons_sc,
                },
            );
        }
    }
    fused_attrs
}

fn building_needs_level_zoom(b: &BuildingOut) -> bool {
    if matches!(
        b.family.as_str(),
        "blacksmith" | "crafting_station" | "guardian" | "hero_flag"
    ) {
        return false;
    }
    if b.grid_top_left.is_none() {
        return false;
    }
    match b.attributes.get("level") {
        Some(lv) => lv.value.is_none() || lv.score < 0.65,
        None => false,
    }
}

struct RefinementStats {
    overview_frames_used: usize,
    targeted_zoom_tiles: usize,
}

fn refine_stitched_from_frames(
    pipe: &mut ParserPipeline,
    frames: &[RgbImage],
    stitched: &StitchResult,
    mosaic_cache: &CachedOverviewFeatures,
    result: &mut ParseResult,
    opts: ParseOptions,
) -> Result<RefinementStats> {
    let Some(lattice) = result.lattice.clone() else {
        return Ok(RefinementStats {
            overview_frames_used: 0,
            targeted_zoom_tiles: 0,
        });
    };

    // 1. Run fast 1-tile overview detection on up to 3 sharp, spatially diverse raw frames.
    // These overview passes feed missing-building recovery and full wall status/level fusion;
    // they intentionally do NOT overwrite 5-tile mosaic building levels because 1-tile overview
    // downscales wide phone recordings (~0.65x) and degrades fine building level cues.
    let anchors = pick_diverse_frames(frames, stitched, 3);
    let mut overview_caches: Vec<(usize, CachedOverviewFeatures)> = Vec::with_capacity(anchors.len());
    let mut missing_votes: BTreeMap<(String, [i32; 2]), Vec<BuildingOut>> = BTreeMap::new();

    for &slot in &anchors {
        let frame = &frames[stitched.frame_indices[slot]];
        let (fw, fh) = frame.dimensions();
        let (raw_dets, cache_opt) =
            pipe.detect_tile(frame, (0, 0, fw, fh), opts.score_threshold, false, true)?;
        let nms_dets = batched_nms(raw_dets, 0.45);
        let tf = &stitched.transforms[slot];

        let mut seen_tile: HashSet<(String, [i32; 2])> = HashSet::new();
        for det in nms_dets {
            let Some((tile, in_hud, proj)) =
                project_detection_to_mosaic(det, (fw, fh), stitched, tf, &lattice)
            else {
                continue;
            };
            let key = (proj.family.clone(), tile);
            if !seen_tile.insert(key.clone()) {
                continue;
            }
            if !in_hud
                && proj.footprint_tiles > 0
                && proj.family != "hero_flag"
                && proj.score >= 0.75
                && proj.visibility_est >= 0.50
            {
                missing_votes.entry(key).or_default().push(proj);
            }
        }
        if let Some(cache) = cache_opt {
            overview_caches.push((slot, cache));
        }
    }

    // 2. Recover any buildings missing from the mosaic (seen cleanly on >= 2 raw frames)
    // BEFORE wall fusion so recovered footprints update wall occupancy and occlusion masks.
    let g = PLAYABLE_GRID_SIZE;
    let plane = g * g;
    let mut initial_occ = vec![0.0_f32; plane];
    for b in &result.buildings {
        if let Some([u, v]) = b.grid_top_left {
            let fp = b.footprint_tiles;
            for x in (u as usize)..(u as usize + fp).min(g) {
                for y in (v as usize)..(v as usize + fp).min(g) {
                    initial_occ[x * g + y] = 1.0;
                }
            }
        }
    }
    recover_missing_buildings(pipe, result, missing_votes, initial_occ);

    // Preserve original 5-tile mosaic building reads so targeted zoomed raw crops can vote
    // cleanly without any low-resolution 1-tile overview dilution.
    let mosaic_snapshot: Vec<BuildingOut> = result.buildings.clone();
    let owned_tiles: HashSet<(String, [i32; 2])> = result
        .buildings
        .iter()
        .filter_map(|b| b.grid_top_left.map(|t| (b.family.clone(), t)))
        .collect();

    let collect_obs = |b: &BuildingOut, votes: &BTreeMap<(String, [i32; 2]), Vec<AttrObs>>| -> Vec<AttrObs> {
        let Some([u0, v0]) = b.grid_top_left else {
            return Vec::new();
        };
        let mut out = votes
            .get(&(b.family.clone(), [u0, v0]))
            .cloned()
            .unwrap_or_default();
        if out.is_empty() {
            for (du, dv) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                let nb = [u0 + du, v0 + dv];
                let key = (b.family.clone(), nb);
                if owned_tiles.contains(&key) {
                    continue;
                }
                if let Some(v) = votes.get(&key) {
                    out.extend(v.iter().cloned());
                }
            }
        }
        out
    };

    // 3. Targeted zoomed 1-tile refinement (at most 3 tiles total) on crisp native raw frames
    // for any mosaic buildings whose level is None or low-confidence (< 0.65).
    let mut zoom_attr_votes: BTreeMap<(String, [i32; 2]), Vec<AttrObs>> = BTreeMap::new();
    let mut targeted_zoom_tiles = 0usize;
    let mut refined_indices: HashSet<usize> = HashSet::new();
    for _ in 0..3 {
        let mut uncertain: Vec<usize> = result
            .buildings
            .iter()
            .enumerate()
            .filter(|(idx, b)| !refined_indices.contains(idx) && building_needs_level_zoom(b))
            .map(|(idx, _)| idx)
            .collect();
        if uncertain.is_empty() {
            break;
        }
        // Prioritize `level.value == None`, then lowest level score.
        uncertain.sort_by(|&a, &b| {
            let la = result.buildings[a].attributes.get("level");
            let lb = result.buildings[b].attributes.get("level");
            let na = la.is_none_or(|x| x.value.is_none());
            let nb = lb.is_none_or(|x| x.value.is_none());
            nb.cmp(&na).then_with(|| {
                let sa = la.map(|x| x.score).unwrap_or(0.0);
                let sb = lb.map(|x| x.score).unwrap_or(0.0);
                sa.total_cmp(&sb)
            })
        });
        let target_idx = uncertain[0];
        let target_pos = result.buildings[target_idx].position_pixels;

        // Choose the highest-resolution, sharpest registered frame where the target building is
        // cleanly in-bounds and outside fixed HUD chrome (falling back to best in-bounds frame).
        let mut best_frame: Option<(usize, [f64; 2])> = None;
        let mut best_rank = (-1i32, -1.0_f64);
        for (slot, (&fi, tf)) in stitched.frame_indices.iter().zip(&stitched.transforms).enumerate() {
            let frame = &frames[fi];
            let (fw, fh) = (frame.width() as f64, frame.height() as f64);
            let [fx, fy] = mosaic_to_frame(stitched, tf, target_pos);
            let edge_m = (fw.min(fh)) * 0.08;
            if fx < edge_m || fx > fw - edge_m || fy < edge_m || fy > fh - edge_m {
                continue;
            }
            let clean = if is_clash_hud_pixel(fx, fy, fw, fh) { 0 } else { 1 };
            let sharp = stitched.frame_sharpness.get(slot).copied().unwrap_or(0.0);
            // Prefer more zoomed-in frames (`1.0 / tf.scale`) alongside Laplacian sharpness.
            let detail_score = sharp / tf.scale.max(0.25);
            let rank = (clean, detail_score);
            if rank.0 > best_rank.0 || (rank.0 == best_rank.0 && rank.1 > best_rank.1) {
                best_rank = rank;
                best_frame = Some((slot, [fx, fy]));
            }
        }
        let Some((slot, [tx_f, ty_f])) = best_frame else {
            refined_indices.insert(target_idx);
            continue;
        };

        let frame = &frames[stitched.frame_indices[slot]];
        let (fw, fh) = frame.dimensions();
        let tf = &stitched.transforms[slot];
        // Match the ~60% quadrant zoom scale from single-image multi-tile detection so fine
        // building level details render at full native detector resolution (~1.1x scale).
        let crop_w = ((fw as f64) * 0.56).round().clamp(320.0, fw as f64) as u32;
        let crop_h = ((fh as f64) * 0.56).round().clamp(320.0, fh as f64) as u32;

        // Center crop near the target building, nudging toward nearby uncertain buildings that
        // can share the exact same 1-tile zoomed pass.
        let mut sum_x = tx_f;
        let mut sum_y = ty_f;
        let mut cnt = 1.0_f64;
        for &ui in uncertain.iter().skip(1) {
            let [ux, uy] = mosaic_to_frame(stitched, tf, result.buildings[ui].position_pixels);
            if (ux - tx_f).abs() <= (crop_w as f64) * 0.42
                && (uy - ty_f).abs() <= (crop_h as f64) * 0.42
            {
                sum_x += ux;
                sum_y += uy;
                cnt += 1.0;
            }
        }
        let cx = sum_x / cnt;
        let cy = sum_y / cnt;
        let x0 = (cx - (crop_w as f64) * 0.5)
            .round()
            .clamp(0.0, (fw - crop_w) as f64) as u32;
        let y0 = (cy - (crop_h as f64) * 0.5)
            .round()
            .clamp(0.0, (fh - crop_h) as f64) as u32;
        let rect = (x0, y0, x0 + crop_w, y0 + crop_h);

        let (zoom_dets, _) = pipe.detect_tile(frame, rect, opts.score_threshold, false, false)?;
        let zoom_nms = batched_nms(zoom_dets, 0.45);
        targeted_zoom_tiles += 1;

        for det in zoom_nms {
            let Some((tile, in_hud, proj)) =
                project_detection_to_mosaic(det, (fw, fh), stitched, tf, &lattice)
            else {
                continue;
            };
            if proj.score >= 0.45 {
                // High-resolution zoomed raw crop carries 2.5x weight (zero stitching blur).
                zoom_attr_votes.entry((proj.family.clone(), tile)).or_default().push(AttrObs {
                    weight: 2.5,
                    in_hud,
                    building: proj,
                });
            }
        }

        // Re-vote all uncertain buildings whose centers fell inside this zoomed crop.
        for &ui in &uncertain {
            let [ux, uy] = mosaic_to_frame(stitched, tf, result.buildings[ui].position_pixels);
            if ux >= (rect.0 as f64) + 12.0
                && ux <= (rect.2 as f64) - 12.0
                && uy >= (rect.1 as f64) + 12.0
                && uy <= (rect.3 as f64) - 12.0
            {
                refined_indices.insert(ui);
                let obs = collect_obs(&mosaic_snapshot[ui], &zoom_attr_votes);
                if !obs.is_empty() {
                    result.buildings[ui].attributes =
                        vote_building_attributes(&mosaic_snapshot[ui], &obs);
                }
            }
        }
        refined_indices.insert(target_idx);
    }

    // 4. Full Wall Status + Level Probability Fusion across mosaic + diverse raw overview frames,
    // reusing cached backbone maps (~55ms per frame). Mosaic gets higher weight for wall status
    // (hero-erased full-base context), while raw frames get higher weight for wall level because
    // raw phone frames sit at ~10% higher `wall_patch` pixel resolution with zero stitch smoothing.
    if opts.run_walls {
        let mut occupied = vec![0.0_f32; plane];
        let mut building_types = vec![0.0_f32; 2 * plane];
        let mut boxes = Vec::new();
        let mut depths = Vec::new();
        for b in &result.buildings {
            let (Some([u, v]), Some([uc, vc])) = (b.grid_top_left, b.grid_center) else {
                continue;
            };
            let footprint = b.footprint_tiles;
            let channel = if is_defense_family(&b.family) { 0 } else { plane };
            for x in (u as usize)..(u as usize + footprint).min(g) {
                for y in (v as usize)..(v as usize + footprint).min(g) {
                    let cell = x * g + y;
                    occupied[cell] = 1.0;
                    building_types[channel + cell] = 1.0;
                }
            }
            boxes.push(b.bbox_xyxy);
            depths.push(uc + vc);
        }
        let occluded = compute_sprite_occlusion_grid(
            &boxes,
            &depths,
            lattice.camera_scale,
            lattice.origin,
        );

        let mut s_acc = vec![0.0_f64; 3 * plane];
        let mut l_acc = vec![0.0_f64; 21 * plane];
        let mut ws_cell = vec![0.0_f64; plane];
        let mut wl_cell = vec![0.0_f64; plane];
        let mut s_obs_max = vec![0.0_f64; plane];

        let (sp_m, lp_m) = pipe.run_wall_probs_single_lattice(
            mosaic_cache,
            &lattice,
            &occupied,
            &occluded,
            &building_types,
            result.inferred_townhall,
        )?;
        for cell in 0..plane {
            ws_cell[cell] += 2.5;
            wl_cell[cell] += 1.0;
            for c in 0..3 {
                s_acc[c * plane + cell] += 2.5 * (sp_m[c * plane + cell] as f64);
            }
            for c in 0..21 {
                l_acc[c * plane + cell] += 1.0 * (lp_m[c * plane + cell] as f64);
            }
            s_obs_max[cell] = sp_m[plane + cell] as f64;
        }

        for (slot, cache) in &overview_caches {
            let frame = &frames[stitched.frame_indices[*slot]];
            let (fw, fh) = (frame.width() as f64, frame.height() as f64);
            let tf = &stitched.transforms[*slot];
            let scale = tf.scale * stitched.out_scale;
            let view = Lattice {
                origin: mosaic_to_frame(stitched, tf, lattice.origin),
                axial_step_pixels: lattice.axial_step_pixels.map(|n| n / scale),
                camera_scale: lattice.camera_scale / scale,
                mean_snap_error_tiles: lattice.mean_snap_error_tiles,
            };
            let [sx, sy] = view.axial_step_pixels;
            let (sp, lp) = pipe.run_wall_probs_single_lattice(
                cache,
                &view,
                &occupied,
                &occluded,
                &building_types,
                result.inferred_townhall,
            )?;
            for iu in 0..g {
                let u = (iu as f64) - (HALF_GRID as f64) + 0.5;
                for iv in 0..g {
                    let v = (iv as f64) - (HALF_GRID as f64) + 0.5;
                    let px = view.origin[0] + sx * (u - v);
                    let py = view.origin[1] + sy * (u + v);
                    // Only accumulate wall evidence from cells cleanly inside this frame and
                    // outside fixed HUD overlays; per-cell normalization keeps panning frames
                    // from diluting out-of-frame wall probabilities toward empty.
                    if px < sx.abs()
                        || px + sx.abs() >= fw
                        || py < sy.abs()
                        || py + sy.abs() >= fh
                        || is_clash_hud_pixel(px, py, fw, fh)
                    {
                        continue;
                    }
                    let cell = iu * g + iv;
                    ws_cell[cell] += 1.0;
                    wl_cell[cell] += 1.5;
                    for c in 0..3 {
                        s_acc[c * plane + cell] += sp[c * plane + cell] as f64;
                    }
                    for c in 0..21 {
                        l_acc[c * plane + cell] += 1.5 * (lp[c * plane + cell] as f64);
                    }
                    s_obs_max[cell] = s_obs_max[cell].max(sp[plane + cell] as f64);
                }
            }
        }

        let mut s_fused = vec![0.0_f32; 3 * plane];
        let mut l_fused = vec![0.0_f32; 21 * plane];
        for cell in 0..plane {
            let ws = ws_cell[cell].max(1e-6);
            let wl = wl_cell[cell].max(1e-6);
            for c in 0..3 {
                s_fused[c * plane + cell] = (s_acc[c * plane + cell] / ws) as f32;
            }
            for c in 0..21 {
                l_fused[c * plane + cell] = (l_acc[c * plane + cell] / wl) as f32;
            }
            if s_obs_max[cell] >= 0.80 && (s_fused[plane + cell] as f64) >= 0.25 {
                let boosted = (s_fused[plane + cell] as f64).max(0.65 * s_obs_max[cell]);
                s_fused[plane + cell] = boosted as f32;
            }
            let sum = (s_fused[cell] + s_fused[plane + cell] + s_fused[2 * plane + cell]).max(1e-6);
            s_fused[cell] /= sum;
            s_fused[plane + cell] /= sum;
            s_fused[2 * plane + cell] /= sum;
        }

        result.walls = decode_wall_grid(
            &s_fused,
            &l_fused,
            &occupied,
            &occluded,
            result.inferred_townhall,
            0.50,
            opts.wall_occluded_threshold,
            &lattice,
            Some(stitched.mosaic.dimensions()),
        );
    }

    Ok(RefinementStats {
        overview_frames_used: overview_caches.len(),
        targeted_zoom_tiles,
    })
}

fn recover_missing_buildings(
    pipe: &ParserPipeline,
    result: &mut ParseResult,
    observations: BTreeMap<(String, [i32; 2]), Vec<BuildingOut>>,
    mut occupied: Vec<f32>,
) {
    let g = PLAYABLE_GRID_SIZE;
    let townhall = result.inferred_townhall.to_string();
    let mut candidates: Vec<_> = observations.into_iter().filter(|(_, votes)| votes.len() >= 2).collect();
    let support = |votes: &[BuildingOut]| votes.iter().map(|b| b.score).sum::<f64>();
    candidates.sort_by(|a, b| support(&b.1).total_cmp(&support(&a.1)));
    for ((family, [x, y]), votes) in candidates {
        let Some(cap) = pipe.meta.counts_by_family.get(&family).and_then(|m| m.get(&townhall)) else {
            continue;
        };
        if result.buildings.iter().filter(|b| b.family == family && b.grid_top_left.is_some()).count() >= *cap {
            continue;
        }
        let mut building = votes.iter().max_by(|a, b| a.score.total_cmp(&b.score)).unwrap().clone();
        let size = building.footprint_tiles;
        let (x, y) = (x as usize, y as usize);
        if x >= g || y >= g || x + size > g || y + size > g {
            continue;
        }
        let cells = (x..x + size).flat_map(|u| (y..y + size).map(move |v| u * g + v));
        if cells.clone().any(|cell| occupied[cell] > 0.5) {
            continue;
        }
        for cell in cells {
            occupied[cell] = 1.0;
        }
        if let Some(level) = votes.iter()
            .filter_map(|b| b.attributes.get("level"))
            .filter(|level| level.value.is_some())
            .max_by(|a, b| a.score.total_cmp(&b.score))
        {
            building.attributes.insert("level".to_string(), level.clone());
        }
        building.video_frames_seen = Some(votes.len());
        result.buildings.push(building);
    }
}

fn score_stitched_supercharge(
    pipe: &mut ParserPipeline,
    frames: &[RgbImage],
    stitched: &StitchResult,
    buildings: &mut [BuildingOut],
    lattice: &Lattice,
    threshold: f64,
) -> Result<usize> {
    let mut clean_scores = vec![Vec::new(); buildings.len()];
    let mut fallback_scores = vec![Vec::new(); buildings.len()];

    // Score across up to 12 evenly spaced registered raw frames (~55ms each) so pulsing
    // supercharge rings that only glow on ~20% of frames are reliably captured without HUD noise.
    let n = stitched.frame_indices.len().min(stitched.transforms.len());
    let max_sc_frames = 12usize;
    let slots_to_score: Vec<usize> = if n <= max_sc_frames {
        (0..n).collect()
    } else {
        (0..max_sc_frames)
            .map(|k| (k * (n - 1)) / (max_sc_frames - 1))
            .collect()
    };

    for &slot in &slots_to_score {
        let frame = &frames[stitched.frame_indices[slot]];
        let transform = &stitched.transforms[slot];
        let (fw, fh) = (frame.width() as f64, frame.height() as f64);
        let mut projected = Vec::new();
        let mut indices = Vec::new();
        let mut is_hud_flags = Vec::new();
        for (building_index, building) in buildings.iter().enumerate() {
            let [x, y] = mosaic_to_frame(stitched, transform, building.position_pixels);
            let [x1, y1, x2, y2] = building.bbox_xyxy;
            let [left, top] = mosaic_to_frame(stitched, transform, [x1, y1]);
            let [right, bottom] = mosaic_to_frame(stitched, transform, [x2, y2]);
            if left < 4.0 || top < 4.0 || right > fw - 4.0 || bottom > fh - 4.0 {
                continue;
            }
            let mut projected_building = building.clone();
            projected_building.position_pixels = [x, y];
            projected_building.bbox_xyxy = [left, top, right, bottom];
            projected_building.supercharged = None;
            projected.push(projected_building);
            indices.push(building_index);
            is_hud_flags.push(is_clash_hud_pixel(x, y, fw, fh));
        }
        let mut frame_lattice = lattice.clone();
        frame_lattice.axial_step_pixels = lattice
            .axial_step_pixels
            .map(|step| step / (stitched.out_scale * transform.scale));
        pipe.score_supercharge(frame, &mut projected, &frame_lattice, threshold)?;
        for ((building_index, projected_building), in_hud) in
            indices.into_iter().zip(projected).zip(is_hud_flags)
        {
            if let Some(score) = projected_building.supercharged {
                if in_hud {
                    fallback_scores[building_index].push(score.score);
                } else {
                    clean_scores[building_index].push(score.score);
                }
            }
        }
    }

    let mut missing_mosaic_idxs = Vec::new();
    for (idx, ((building, clean), fallback)) in buildings
        .iter_mut()
        .zip(clean_scores)
        .zip(fallback_scores)
        .enumerate()
    {
        let frame_scores = if !clean.is_empty() { clean } else { fallback };
        if frame_scores.is_empty() {
            missing_mosaic_idxs.push(idx);
            continue;
        }
        // Supercharge lightning rings pulse bright on only ~15-20% of frames and can be
        // briefly covered by patrolling heroes. Using p95 across up to 12 raw frames captures
        // a genuine ~0.9-1.0 pulse while still rejecting an isolated mid-confidence glitch.
        let p95 = percentile(&frame_scores, 95.0);
        building.supercharged = Some(SuperchargeOut {
            value: p95 >= threshold,
            score: round_n(p95, 4),
            source: "video_raw_p95".to_string(),
            frame_scores: Some(frame_scores.iter().map(|&x| round_n(x, 3)).collect()),
        });
    }

    // Fallback to mosaic supercharge only for buildings that were clipped on every raw frame.
    if !missing_mosaic_idxs.is_empty() {
        let mut sub: Vec<BuildingOut> = missing_mosaic_idxs
            .iter()
            .map(|&idx| buildings[idx].clone())
            .collect();
        pipe.score_supercharge(&stitched.mosaic, &mut sub, lattice, threshold)?;
        for (idx, b) in missing_mosaic_idxs.into_iter().zip(sub) {
            if b.supercharged.is_some() {
                buildings[idx].supercharged = b.supercharged;
            }
        }
    }

    Ok(slots_to_score.len())
}

pub fn fuse_multi_frame(
    pipe: &mut ParserPipeline,
    frames: &[RgbImage],
    opts: ParseOptions,
    source_meta: Option<serde_json::Value>,
    allow_stitch: bool,
    include_source: bool,
    temporal_video: bool,
) -> Result<(ParseResult, Option<String>)> {
    let t0 = Instant::now();
    if frames.len() == 1 {
        let (res, _) = pipe.predict_with_cache(&frames[0], opts)?;
        return Ok((res, preview_jpeg(&frames[0], include_source)?));
    }

    // The mosaic is the parser's coordinate space. A submitted frame has a
    // different origin and can cover only part of the panorama.
    if allow_stitch {
        if let Some(stitched) = stitch_frames_to_mosaic(frames) {
            let layout_opts = ParseOptions {
                run_scenery: false,
                run_supercharge: false,
                ..opts
            };
            let (mut res, mosaic_cache) = pipe.predict_with_cache(&stitched.mosaic, layout_opts)?;
            let has_town_hall = res.buildings.iter().any(|b| {
                b.family == "town_hall" && b.grid_top_left.is_some()
            });
            if res.lattice.is_some() && has_town_hall && res.buildings.len() >= 10 {
                let ref_stats = refine_stitched_from_frames(
                    pipe,
                    frames,
                    &stitched,
                    &mosaic_cache,
                    &mut res,
                    opts,
                )?;
                let sc_frames = if let (true, Some(lattice)) = (opts.run_supercharge, &res.lattice) {
                    score_stitched_supercharge(
                        pipe,
                        frames,
                        &stitched,
                        &mut res.buildings,
                        lattice,
                        opts.supercharge_threshold,
                    )?
                } else {
                    0
                };
                if let (true, Some(lattice)) = (opts.run_scenery, &res.lattice) {
                    res.scenery = Some(score_stitched_scenery(pipe, &stitched.mosaic, lattice)?);
                }
                let mut meta = source_meta.clone().unwrap_or_else(|| serde_json::json!({
                    "source": "images_base64",
                    "sampled_frames": frames.len(),
                }));
                meta["stitch_mode"] = serde_json::json!("panoramic_mosaic");
                meta["stitch_ms"] = serde_json::json!(stitched.stitch_ms);
                meta["mean_pair_ncc"] = serde_json::json!(stitched.mean_pair_ncc);
                meta["is_panning"] = serde_json::json!(stitched.is_panning);
                meta["parsed_frames"] = serde_json::json!(1 + ref_stats.overview_frames_used);
                meta["overview_frames_used"] = serde_json::json!(ref_stats.overview_frames_used);
                meta["targeted_zoom_tiles"] = serde_json::json!(ref_stats.targeted_zoom_tiles);
                meta["supercharge_frames_used"] = serde_json::json!(sc_frames);
                meta["aligned_frames_used"] = serde_json::json!(stitched.transforms.len());
                meta["total_video_pipeline_ms"] = serde_json::json!(round_n(t0.elapsed().as_secs_f64() * 1000.0, 1));
                res.video_meta = Some(meta);
                return Ok((res, preview_jpeg(&stitched.mosaic, include_source)?));
            }
        }
    }

    // Fallback multi-frame fusion for jump cuts, weak overlap, or screenshot sets.
    // Cap detector work strictly (1-tile overview on up to 6 frames + full 5-tile pass on the
    // hero-erased median = <=11 tiles total) so unstitchable clips never stall or time out on CPU.
    // Explicit temporal video mode uses every sampled frame at the normal detector resolution,
    // like the original GPU parser. CPU fallbacks keep the bounded overview path.
    let use_fast_overview = !temporal_video && frames.len() >= 3;
    let raw_opts = ParseOptions {
        multi_tile: if use_fast_overview { false } else { opts.multi_tile },
        run_walls: false,
        run_scenery: false,
        ..opts
    };
    let max_fallback_frames = if temporal_video { frames.len() } else { 6 };
    let sample_indices: Vec<usize> = if frames.len() <= max_fallback_frames {
        (0..frames.len()).collect()
    } else {
        (0..max_fallback_frames)
            .map(|k| (k * (frames.len() - 1)) / (max_fallback_frames - 1))
            .collect()
    };
    let mut frame_results: Vec<(usize, ParseResult, CachedOverviewFeatures)> = Vec::new();
    for idx in sample_indices {
        let im = &frames[idx];
        let (res, cache) = pipe.predict_with_cache(im, raw_opts)?;
        if res.lattice.is_some() && res.buildings.len() >= 10 {
            frame_results.push((idx, res, cache));
        }
    }

    if frame_results.is_empty() {
        let (res0, _) = pipe.predict_with_cache(&frames[0], opts)?;
        return Ok((res0, preview_jpeg(&frames[0], include_source)?));
    }

    // Pick best reference frame (most buildings, lowest snap error)
    let ref_pos = (0..frame_results.len())
        .max_by(|&a, &b| {
            let ra = &frame_results[a].1;
            let rb = &frame_results[b].1;
            let cmp_n = ra.buildings.len().cmp(&rb.buildings.len());
            if cmp_n != std::cmp::Ordering::Equal {
                return cmp_n;
            }
            let ea = ra.lattice.as_ref().map(|l| l.mean_snap_error_tiles).unwrap_or(1.0);
            let eb = rb.lattice.as_ref().map(|l| l.mean_snap_error_tiles).unwrap_or(1.0);
            eb.total_cmp(&ea)
        })
        .unwrap();
    let ref_im = &frames[frame_results[ref_pos].0];
    let ref_lat = frame_results[ref_pos].1.lattice.clone().unwrap();
    let (rw, rh) = ref_im.dimensions();

    let max_bldgs = frame_results
        .iter()
        .map(|(_, r, _)| r.buildings.len())
        .max()
        .unwrap_or(1) as f64;
    let frame_quality = |r: &ParseResult| -> f64 {
        let ratio = (r.buildings.len() as f64) / max_bldgs.max(1.0);
        if ratio >= 0.85 {
            1.0
        } else if ratio >= 0.75 {
            0.45
        } else {
            0.12
        }
    };

    // 2. Lattice-aligned per-pixel temporal median image (erases flying heroes & drifting HP bars)
    let mut aligned: Vec<RgbImage> = Vec::new();
    for (orig_idx, res, _) in &frame_results {
        if frame_results.len() >= 4 && (res.buildings.len() as f64) < 0.75 * max_bldgs {
            continue;
        }
        let lat = res.lattice.as_ref().unwrap();
        let sc_ratio = lat.camera_scale / ref_lat.camera_scale.max(1e-6);
        if (0.65..=1.55).contains(&sc_ratio) {
            aligned.push(warp_frame_to_reference_lattice(
                &frames[*orig_idx],
                lat.origin,
                lat.axial_step_pixels,
                ref_lat.origin,
                ref_lat.axial_step_pixels,
                rw,
                rh,
            ));
        }
    }

    let median_im: RgbImage = if aligned.len() >= 3 {
        let n_al = aligned.len();
        let mut med = RgbImage::new(rw, rh);
        let mut vals = vec![0u8; n_al];
        let mid = n_al / 2;
        for y in 0..rh {
            for x in 0..rw {
                let mut px = [0u8; 3];
                let off = ((y * rw + x) * 3) as usize;
                for c in 0..3 {
                    for (k, a) in aligned.iter().enumerate() {
                        vals[k] = a.as_raw()[off + c];
                    }
                    vals.sort_unstable();
                    px[c] = if n_al % 2 == 1 {
                        vals[mid]
                    } else {
                        ((vals[mid - 1] as u16 + vals[mid] as u16) / 2) as u8
                    };
                }
                med.put_pixel(x, y, Rgb(px));
            }
        }
        med
    } else {
        ref_im.clone()
    };

    // Run full detection on the hero-erased temporal median frame
    let med_opts = ParseOptions {
        run_walls: false,
        run_scenery: false,
        ..opts
    };
    let (med_res, med_cache) = pipe.predict_with_cache(&median_im, med_opts)?;
    let use_med = med_res.lattice.is_some()
        && med_res.buildings.len() + 5 >= frame_results[ref_pos].1.buildings.len();
    let base_res = if use_med { &med_res } else { &frame_results[ref_pos].1 };
    let base_lat: Lattice = base_res.lattice.clone().unwrap();

    // 3. Consensus Town Hall level
    let mut th_votes: HashMap<i32, f64> = HashMap::new();
    *th_votes.entry(base_res.inferred_townhall).or_insert(0.0) += 2.5;
    for (_, res, _) in &frame_results {
        *th_votes.entry(res.inferred_townhall).or_insert(0.0) += frame_quality(res);
    }
    let th_final = th_votes
        .into_iter()
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(k, _)| k)
        .unwrap_or(18);

    // 4. Visibility-weighted multi-frame building clustering & voting
    struct Cluster {
        family: String,
        u0_rep: i32,
        v0_rep: i32,
        obs: Vec<(f64, bool, BuildingOut)>,
    }

    let mut sources: Vec<(f64, bool, &ParseResult)> = Vec::with_capacity(frame_results.len() + 1);
    sources.push((2.2, true, base_res));
    for (_, res, _) in &frame_results {
        sources.push((frame_quality(res), false, res));
    }

    let mut clusters: Vec<Cluster> = Vec::new();
    for (f_wt, is_med, res) in &sources {
        for b in &res.buildings {
            if b.family == "guardian" {
                continue;
            }
            let Some([u0, v0]) = b.grid_top_left else {
                continue;
            };
            let mut best_idx: Option<usize> = None;
            let mut best_d = 99;
            for (ci, cl) in clusters.iter().enumerate() {
                if cl.family != b.family {
                    continue;
                }
                let d_man = (cl.u0_rep - u0).abs() + (cl.v0_rep - v0).abs();
                if d_man <= 1 && d_man < best_d {
                    best_d = d_man;
                    best_idx = Some(ci);
                }
            }
            if let Some(ci) = best_idx {
                clusters[ci].obs.push((*f_wt, *is_med, b.clone()));
            } else {
                clusters.push(Cluster {
                    family: b.family.clone(),
                    u0_rep: u0,
                    v0_rep: v0,
                    obs: vec![(*f_wt, *is_med, b.clone())],
                });
            }
        }
    }

    let th_key = th_final.to_string();
    clusters.sort_by(|a, b| {
        let sa: f64 = a
            .obs
            .iter()
            .map(|(fw, _, x)| fw * x.score * (0.4 + 0.6 * x.visibility_est))
            .sum();
        let sb: f64 = b
            .obs
            .iter()
            .map(|(fw, _, x)| fw * x.score * (0.4 + 0.6 * x.visibility_est))
            .sum();
        sb.total_cmp(&sa)
    });

    let g = PLAYABLE_GRID_SIZE;
    let mut occ = vec![0.0_f32; g * g];
    let mut btype = vec![0.0_f32; 2 * g * g];
    let mut used_fam: HashMap<String, usize> = HashMap::new();
    let mut fused_buildings: Vec<BuildingOut> = Vec::new();
    let [ox, oy] = base_lat.origin;
    let [sx, sy] = base_lat.axial_step_pixels;
    let min_support = (0.30 * (frame_results.len() as f64)).max(1.0);

    for cl in &clusters {
        let cap = pipe
            .meta
            .counts_by_family
            .get(&cl.family)
            .and_then(|m| m.get(&th_key))
            .copied()
            .unwrap_or(10);
        let used = *used_fam.get(&cl.family).unwrap_or(&0);
        if used >= cap {
            continue;
        }
        let tot_support: f64 = cl.obs.iter().map(|(fw, _, _)| *fw).sum();
        if frame_results.len() >= 3 && tot_support < min_support {
            continue;
        }

        // Visibility-weighted position vote
        let mut pos_votes: HashMap<(i32, i32), f64> = HashMap::new();
        for (fw, _, b) in &cl.obs {
            if let Some([u0, v0]) = b.grid_top_left {
                let w = fw * b.score * (0.3 + 0.7 * b.visibility_est);
                *pos_votes.entry((u0, v0)).or_insert(0.0) += w;
            }
        }
        let mut pos_order: Vec<((i32, i32), f64)> = pos_votes.into_iter().collect();
        pos_order.sort_by(|a, b| b.1.total_cmp(&a.1));

        let fp = footprint_tiles(&cl.family);
        let mut chosen_tl: Option<(i32, i32)> = None;
        for ((cu, cv), _) in pos_order {
            if fp == 0 {
                chosen_tl = Some((cu, cv));
                break;
            }
            if cu >= 0 && cv >= 0 && (cu as usize) + fp <= g && (cv as usize) + fp <= g {
                let mut free = true;
                'chk: for iu in (cu as usize)..((cu as usize) + fp) {
                    for iv in (cv as usize)..((cv as usize) + fp) {
                        if occ[iu * g + iv] > 0.5 {
                            free = false;
                            break 'chk;
                        }
                    }
                }
                if free {
                    chosen_tl = Some((cu, cv));
                    break;
                }
            }
        }
        let Some((u0, v0)) = chosen_tl else {
            continue;
        };
        if fp > 0 {
            let ch_off = if is_defense_family(&cl.family) { 0 } else { g * g };
            for iu in (u0 as usize)..((u0 as usize) + fp) {
                for iv in (v0 as usize)..((v0 as usize) + fp) {
                    occ[iu * g + iv] = 1.0;
                    btype[ch_off + iu * g + iv] = 1.0;
                }
            }
        }
        *used_fam.entry(cl.family.clone()).or_insert(0) += 1;

        let best_obs = cl
            .obs
            .iter()
            .max_by(|a, b| {
                let sa = a.0 * a.2.score * (0.25 + 0.75 * a.2.visibility_est);
                let sb = b.0 * b.2.score * (0.25 + 0.75 * b.2.visibility_est);
                sa.total_cmp(&sb)
            })
            .unwrap();
        let mut fused_b = best_obs.2.clone();
        let uc = (u0 as f64) - (HALF_GRID as f64) + (fp as f64) * 0.5;
        let vc = (v0 as f64) - (HALF_GRID as f64) + (fp as f64) * 0.5;
        fused_b.grid_top_left = Some([u0, v0]);
        fused_b.grid_center = Some([uc, vc]);
        fused_b.position_pixels = [
            round_n(ox + sx * (uc - vc), 1),
            round_n(oy + sy * (uc + vc), 1),
        ];
        fused_b.video_frames_seen = Some(cl.obs.iter().filter(|(_, is_m, _)| !*is_m).count());

        // Visibility-weighted attribute voting
        let mut attr_keys: HashSet<String> = HashSet::new();
        for (_, _, b) in &cl.obs {
            for k in b.attributes.keys() {
                attr_keys.insert(k.clone());
            }
        }
        let mut fused_attrs = BTreeMap::new();
        for ak in attr_keys {
            let mut val_weights: HashMap<String, (serde_json::Value, f64, f64)> = HashMap::new();
            let mut tot_w = 0.0_f64;
            for (fw, _, b) in &cl.obs {
                let Some(ad) = b.attributes.get(&ak) else {
                    continue;
                };
                let cand = ad.value.as_ref().unwrap_or(&ad.candidate);
                let key_s = cand.to_string();
                let w = fw * (0.2 + 0.8 * b.visibility_est) * ad.score;
                tot_w += w;
                let entry = val_weights
                    .entry(key_s)
                    .or_insert_with(|| (cand.clone(), 0.0, 0.0));
                entry.1 += w;
                entry.2 = entry.2.max(ad.score);
            }
            if let Some((_, (win_val, win_w, best_sc))) = val_weights
                .into_iter()
                .max_by(|a, b| a.1 .1.total_cmp(&b.1 .1))
            {
                let cons_sc =
                    round_n((0.5 * best_sc + 0.5 * (win_w / tot_w.max(1e-6))).min(0.9999), 4);
                fused_attrs.insert(
                    ak,
                    AttrValue {
                        value: if cons_sc >= 0.40 {
                            Some(win_val.clone())
                        } else {
                            None
                        },
                        candidate: win_val,
                        score: cons_sc,
                    },
                );
            }
        }
        fused_b.attributes = fused_attrs;

        // Supercharge: 85th percentile across RAW frames (median frame softens sparks)
        let raw_sc: Vec<f64> = cl
            .obs
            .iter()
            .filter(|(_, is_m, _)| !*is_m)
            .filter_map(|(_, _, b)| b.supercharged.as_ref().map(|s| s.score))
            .collect();
        if !raw_sc.is_empty() {
            let p85 = percentile(&raw_sc, 85.0);
            fused_b.supercharged = Some(SuperchargeOut {
                value: p85 >= opts.supercharge_threshold,
                score: round_n(p85, 4),
                source: "video_raw_p85".to_string(),
                frame_scores: Some(raw_sc.iter().map(|&x| round_n(x, 3)).collect()),
            });
        }
        fused_buildings.push(fused_b);
    }

    // 5. Multi-frame Wall Probability Fusion REUSING cached backbone feature maps (zero extra detector passes!)
    let plane = g * g;
    let b_boxes: Vec<[f64; 4]> = fused_buildings.iter().map(|b| b.bbox_xyxy).collect();
    let b_depths: Vec<f64> = fused_buildings
        .iter()
        .filter_map(|b| b.grid_center.map(|gc| gc[0] + gc[1]))
        .collect();
    let sprite_occ = if b_boxes.len() == b_depths.len() && !b_boxes.is_empty() {
        compute_sprite_occlusion_grid(&b_boxes, &b_depths, base_lat.camera_scale, base_lat.origin)
    } else {
        vec![0.0_f32; plane]
    };

    let mut s_acc = vec![0.0_f64; 3 * plane];
    let mut l_acc = vec![0.0_f64; 21 * plane];
    let mut s_obs_max = vec![0.0_f64; plane];
    let mut w_tot = 0.0_f64;

    if opts.run_walls {
        // Median frame (2.5x weight)
        let (sp_m, lp_m) = pipe.run_wall_probs_single_lattice(
            &med_cache,
            &base_lat,
            &occ,
            &sprite_occ,
            &btype,
            th_final,
        )?;
        for i in 0..(3 * plane) {
            s_acc[i] += 2.5 * (sp_m[i] as f64);
        }
        for i in 0..(21 * plane) {
            l_acc[i] += 2.5 * (lp_m[i] as f64);
        }
        for i in 0..plane {
            s_obs_max[i] = s_obs_max[i].max(sp_m[plane + i] as f64);
        }
        w_tot += 2.5;

        // Reuse the raw frames' cached overview backbone maps.
        let step = (frame_results.len() / 6).max(1);
        for (_, res, cache) in frame_results.iter().step_by(step).take(6) {
            let lat_w = res.lattice.as_ref().unwrap();
            let (sp, lp) = pipe.run_wall_probs_single_lattice(
                cache,
                lat_w,
                &occ,
                &sprite_occ,
                &btype,
                th_final,
            )?;
            for i in 0..(3 * plane) {
                s_acc[i] += sp[i] as f64;
            }
            for i in 0..(21 * plane) {
                l_acc[i] += lp[i] as f64;
            }
            for i in 0..plane {
                s_obs_max[i] = s_obs_max[i].max(sp[plane + i] as f64);
            }
            w_tot += 1.0;
        }
    }

    let walls_out = if w_tot > 0.0 {
        let mut s_fused: Vec<f32> = s_acc.iter().map(|&v| (v / w_tot) as f32).collect();
        let l_fused: Vec<f32> = l_acc.iter().map(|&v| (v / w_tot) as f32).collect();
        for i in 0..plane {
            if s_obs_max[i] >= 0.80 && (s_fused[plane + i] as f64) >= 0.25 {
                let boosted = (s_fused[plane + i] as f64).max(0.65 * s_obs_max[i]);
                s_fused[plane + i] = boosted as f32;
            }
            let sum = (s_fused[i] + s_fused[plane + i] + s_fused[2 * plane + i]).max(1e-6);
            s_fused[i] /= sum;
            s_fused[plane + i] /= sum;
            s_fused[2 * plane + i] /= sum;
        }
        decode_wall_grid(
            &s_fused,
            &l_fused,
            &occ,
            &sprite_occ,
            th_final,
            0.50,
            opts.wall_occluded_threshold,
            &base_lat,
            None,
        )
    } else {
        Vec::new()
    };

    // 6. Multi-frame Scenery Fusion (median + up to 5 diverse raw frames in one batch)
    let scenery_out = if opts.run_scenery {
        Some(score_video_scenery(pipe, frames, Some(&median_im), 2.0)?)
    } else {
        None
    };

    let mut vmeta = match source_meta {
        Some(serde_json::Value::Object(map)) => map,
        _ => {
            let mut m = serde_json::Map::new();
            m.insert("source".to_string(), serde_json::json!("images_base64"));
            m.insert("sampled_frames".to_string(), serde_json::json!(frames.len()));
            m
        }
    };
    // The lattice lives in this submitted frame's pixel space, even when
    // detections came from the median image. Studio uses the index for Compare.
    vmeta.insert(
        "reference_frame_index".to_string(),
        serde_json::json!(frame_results[ref_pos].0),
    );
    vmeta.insert(
        "parsed_frames".to_string(),
        serde_json::json!(frame_results.len()),
    );
    vmeta.insert("stitch_mode".to_string(), serde_json::json!("temporal_median"));
    vmeta.insert("aligned_frames_used".to_string(), serde_json::json!(aligned.len()));
    vmeta.insert(
        "total_video_pipeline_ms".to_string(),
        serde_json::json!(round_n(t0.elapsed().as_secs_f64() * 1000.0, 1)),
    );

    Ok((ParseResult {
        image_size: [rw, rh],
        inferred_townhall: th_final,
        lattice: Some(base_lat),
        buildings: fused_buildings,
        walls: walls_out,
        solver_rejected: None,
        scenery: scenery_out,
        timings_ms: None,
        video_meta: Some(serde_json::Value::Object(vmeta)),
    }, preview_jpeg(ref_im, include_source)?))
}
