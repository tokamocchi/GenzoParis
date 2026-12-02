//! スマートプレビュー（PRV-05）: 元のファイルがつながっていなくても現像できるようにする、縮小した中間の画像。
//!
//! # 何を保存するか
//!
//! 写真（variant）ごとに、段階 A1（センサー処理の後。作業色空間のリニアの値）の画像を長辺
//! [`SMART_PREVIEW_LONG_EDGE`] px で保存する（`data_dir/smart-previews/<世代>/<variant>.gzsp`）。座標系に要る情報
//! （元の寸法・既定の切り抜き・向き・埋め込みのレンズ補正の情報）と、画面に見せる入力の情報も一緒に持つ。
//!
//! `<世代>` はカタログのキャッシュの世代（`cache_generation`）から決まる名前（[`dir_name`]）。variant・ファイルの
//! ID はカタログの中だけの番号なので、別のカタログが同じデータのフォルダを使っても、バックアップから復元して
//! ID が再利用されても、別の写真のスマートプレビューを読んだり消したりしないように分ける（サムネイル・標準
//! プレビューのキャッシュと同じ考え方）。ヘッダーにも世代を書き、読むときに確かめる。復元の後は世代が変わる
//! ので、前のスマートプレビューは使われない（作り直す。前の世代のフォルダは自動では消さない）。
//!
//! # 使い方
//!
//! - 作る: [`Core::build_smart_previews`]（元のファイルが要る。今の現像設定のセンサー処理で作る）。
//! - 使う: 現像の画面を開くとき、元のファイルが見つからなければ（オフラインのドライブなど）、スマート
//!   プレビューを入力にする（genzo-pipeline の `SourceImage::Reduced`。[`load`]）。段階 B・C（露光量・
//!   トーンカーブ・色・切り抜き・マスクなど）はふつうに働く。
//! - 消す: [`Core::discard_smart_previews`]。
//!
//! # 制限（v1）
//!
//! - センサー処理の設定（WB・ノイズ軽減・ハイライトの復元・周辺減光と倍率色収差・カメラプロファイル）は、作った
//!   ときの値のまま。オフラインの間に変えた値は設定には保存されるが、表示には反映されない（元のファイルが
//!   つながると反映される）。
//! - 等倍の表示は縮小した画像からの拡大（細部はない）。書き出し・サムネイルの作り直しには使わない（元の
//!   ファイルが要る）。
//! - 負の値（色域の外）は 0 に、[`ENCODE_MAX`] を超える値はその値に丸めて保存する。
//! - 元のファイルの内容が変わった（リビジョンが違う）スマートプレビューは使わない。
//!
//! # 形式
//!
//! `GZSP1\n`、ヘッダーの長さ（u32・リトルエンディアン）、ヘッダー（JSON。[`Header`]）、画素（16 ビットの RGB の
//! PNG。値は `65535 × sqrt(v / ENCODE_MAX)`）。自分で書いたファイルだけを読むが、寸法・長さは読むときに確かめる。

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use genzo_jobs::CancellationToken;
use genzo_media::png_io::{decode_rgb16_png, encode_rgb16_png};
use genzo_media::{ProtectedFiles, write_atomically};
use genzo_model::{
    AssetKind, ConflictPolicy, Orientation, PhotoMetadata, RenderDeps, RenderQuality, VariantId,
};
use genzo_pipeline::lens::ProfileDistortion;
use genzo_pipeline::{
    A1Image, ColorContract, InputKind, PhotoSource, RgbImage, SourceId, SourceImage,
};
use genzo_raw::{LensCorrectionData, PixelRect};
use genzo_worker::Lane;
use serde::{Deserialize, Serialize};

use crate::Core;
use crate::core::Inner;
use crate::error::ApiError;
use crate::previews::{LoadedSource, VariantFile, load_source, variant_file};
use crate::types::SourceInfo;

/// スマートプレビューの長辺（px）。
pub const SMART_PREVIEW_LONG_EDGE: u32 = 2560;

/// 保存する値の上限（リニアの値。これを超える値は丸める）。
pub const ENCODE_MAX: f32 = 16.0;

/// ファイルの先頭の印。
const MAGIC: &[u8; 6] = b"GZSP1\n";
/// 形式の版。
const FORMAT_VERSION: u32 = 1;
/// ヘッダーの長さの上限。
const MAX_HEADER_BYTES: usize = 1 << 20;
/// ファイルの大きさの上限。
const MAX_FILE_BYTES: u64 = 256 << 20;
/// スマートプレビューの入力のリビジョンに立てる印（エンジンのキャッシュのキーを、元のファイルから作ったものと
/// 分ける。センサー処理の設定が違っても同じ画像を返すため）。
const REDUCED_REVISION_BIT: u32 = 1 << 31;

/// スマートプレビューのヘッダー。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Header {
    version: u32,
    /// カタログのキャッシュの世代（別のカタログ・復元の前のものを使わないため）。
    generation: String,
    variant_id: VariantId,
    file_id: genzo_model::FileId,
    file_revision: u32,
    /// 元の寸法（S）。
    sensor_size: (u32, u32),
    /// 画像が覆う S の範囲。
    sensor_extent: (f64, f64),
    default_crop: Option<PixelRect>,
    orientation: Orientation,
    /// シーン参照（RAW）か。
    scene_referred: bool,
    /// 埋め込みのレンズ補正の情報（歪曲補正に使う）。
    lens_correction: Option<LensCorrectionData>,
    /// 画面に見せる入力の情報。
    info: SourceInfo,
    metadata: PhotoMetadata,
    render_deps: RenderDeps,
    /// 値の上限（[`ENCODE_MAX`]）。
    encode_max: f32,
}

/// スマートプレビューの状態（写真ごと。[`Core::smart_preview_status`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SmartPreviewStatus {
    /// variant。
    pub variant_id: VariantId,
    /// あるか。
    pub exists: bool,
    /// ファイルの大きさ（バイト。なければ 0）。
    pub bytes: u64,
}

/// スマートプレビューの処理で失敗した写真。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SmartPreviewFailure {
    /// variant。
    pub variant_id: VariantId,
    /// 元のファイルの名前。
    pub name: String,
    /// 理由。
    pub message: String,
}

/// スマートプレビューを作った結果（[`Core::build_smart_previews`]）。
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SmartPreviewBuildReport {
    /// 作った数（作り直しを含む）。
    pub built: u64,
    /// 書いたバイト数の合計。
    pub bytes: u64,
    /// 動画なので飛ばした数。
    pub skipped_videos: u64,
    /// 失敗した写真（元のファイルが見つからないなど）。
    pub failed: Vec<SmartPreviewFailure>,
}

/// キャッシュの世代から決まる、フォルダの名前（16 進数 32 文字。世代の文字列をそのままパスに使わない）。
fn dir_name(generation: &str) -> String {
    let mut h = blake3::Hasher::new();
    h.update(b"genzo.smart_preview.dir.v1\0");
    h.update(generation.as_bytes());
    h.finalize().to_hex()[..32].to_owned()
}

/// スマートプレビューのフォルダ（開いているカタログの分。モジュールの doc）。
fn dir_of(inner: &Inner) -> PathBuf {
    inner
        .config
        .data_dir
        .join("smart-previews")
        .join(dir_name(&inner.cache_generation))
}

/// 写真のスマートプレビューのファイル。
fn path_of(inner: &Inner, variant_id: VariantId) -> PathBuf {
    dir_of(inner).join(format!("{variant_id}.gzsp"))
}

/// 画素の値を 16 ビットにする（負・NaN は 0、[`ENCODE_MAX`] を超える値は上限）。
fn encode_value(v: f32) -> u16 {
    // 負・0・NaN は 0。
    if v.is_nan() || v <= 0.0 {
        return 0;
    }
    ((v.min(ENCODE_MAX) / ENCODE_MAX).sqrt() * 65535.0 + 0.5) as u16
}

/// 16 ビットの値を画素の値に戻す。
fn decode_value(n: u16, max: f32) -> f32 {
    let t = f32::from(n) / 65535.0;
    t * t * max
}

/// ファイルのバイト列にする。
fn encode(header: &Header, image: &RgbImage) -> Result<Vec<u8>, ApiError> {
    let values: Vec<u16> = image.as_flat().iter().map(|&v| encode_value(v)).collect();
    let png = encode_rgb16_png(image.width(), image.height(), &values)?;
    let json = serde_json::to_vec(header)
        .map_err(|e| ApiError::InvalidArgument(format!("スマートプレビューのヘッダー: {e}")))?;
    let mut out = Vec::with_capacity(MAGIC.len() + 4 + json.len() + png.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(json.len() as u32).to_le_bytes());
    out.extend_from_slice(&json);
    out.extend_from_slice(&png);
    Ok(out)
}

/// ファイルのバイト列を読む（形式・寸法が合わなければ理由を返す）。
fn decode(bytes: &[u8]) -> Result<(Header, RgbImage), String> {
    let rest = bytes
        .strip_prefix(MAGIC.as_slice())
        .ok_or("スマートプレビューの形式ではありません")?;
    let (len, rest) = rest
        .split_first_chunk::<4>()
        .ok_or("ヘッダーが途中で切れています")?;
    let len = u32::from_le_bytes(*len) as usize;
    if len > MAX_HEADER_BYTES || len > rest.len() {
        return Err("ヘッダーの長さが不正です".to_owned());
    }
    let (json, png) = rest.split_at(len);
    let header: Header = serde_json::from_slice(json).map_err(|e| format!("ヘッダー: {e}"))?;
    if header.version != FORMAT_VERSION {
        return Err(format!("形式の版 {} は読めません", header.version));
    }
    if !(header.encode_max.is_finite() && header.encode_max > 0.0) {
        return Err("値の上限が不正です".to_owned());
    }
    let (w, h, values) =
        decode_rgb16_png(png, SMART_PREVIEW_LONG_EDGE).map_err(|e| e.to_string())?;
    let data: Vec<[f32; 3]> = values
        .chunks_exact(3)
        .map(|p| {
            [
                decode_value(p[0], header.encode_max),
                decode_value(p[1], header.encode_max),
                decode_value(p[2], header.encode_max),
            ]
        })
        .collect();
    let image =
        RgbImage::from_vec(w, h, ColorContract::B2Working, data).map_err(|e| e.to_string())?;
    Ok((header, image))
}

/// 写真のスマートプレビューを読み、現像の入力にする。なければ・古ければ・読めなければ `None`（読めない理由は
/// ログに出す）。
pub(crate) fn load(inner: &Inner, file: &VariantFile) -> Option<LoadedSource> {
    let path = path_of(inner, file.variant_id);
    let size = fs::metadata(&path).ok().filter(|m| m.is_file())?.len();
    if size > MAX_FILE_BYTES {
        tracing::warn!(path = %path.display(), size, "スマートプレビューが大きすぎます");
        return None;
    }
    let bytes = fs::read(&path).ok()?;
    let (header, image) = match decode(&bytes) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(path = %path.display(), error = %e, "スマートプレビューを読めません");
            return None;
        }
    };
    // 別のカタログ・別の写真・内容が変わる前のファイルのものは使わない。
    if header.generation != inner.cache_generation
        || header.variant_id != file.variant_id
        || header.file_id != file.file_id
        || header.file_revision != file.revision
    {
        return None;
    }
    let lens_geometry = header
        .lens_correction
        .as_ref()
        .and_then(|d| ProfileDistortion::from_data(d, header.sensor_size));
    let a1 = A1Image {
        image,
        sensor_size: header.sensor_size,
        sensor_extent: header.sensor_extent,
        default_crop: header.default_crop,
        orientation: header.orientation,
        quality: RenderQuality::Final,
        warnings: Vec::new(),
        non_finite_replaced: 0,
        input_kind: if header.scene_referred {
            InputKind::SceneReferred
        } else {
            InputKind::DisplayReferred
        },
        lens_geometry,
    };
    let id = SourceId::new(file.file_id, file.revision | REDUCED_REVISION_BIT);
    let source = match PhotoSource::new(id, SourceImage::Reduced(Arc::new(a1))) {
        Ok(s) => s,
        Err(e) => {
            tracing::warn!(path = %path.display(), error = %e, "スマートプレビューの内容が不正です");
            return None;
        }
    };
    let mut info = header.info;
    info.smart_preview = true;
    Some(LoadedSource {
        source,
        metadata: header.metadata,
        info,
        file: file.clone(),
        render_deps: header.render_deps,
    })
}

/// 写真 1 枚のスマートプレビューを作って書く。書いたバイト数。
fn build_one(inner: &Arc<Inner>, file: &VariantFile) -> Result<u64, ApiError> {
    let token = CancellationToken::new();
    let loaded = load_source(inner, file, Lane::Batch, &token)?;
    let state = inner.with_catalog(|c| c.develop_state(file.variant_id))?;
    let settings =
        crate::deps::with_render_deps(&inner.engine, &state.settings, &loaded.render_deps);
    let a1 = inner.engine.sensor_a1(
        &loaded.source,
        &settings,
        RenderQuality::Final,
        SMART_PREVIEW_LONG_EDGE,
    )?;
    let lens_correction = match &loaded.source.image {
        SourceImage::Raw(raw) => raw.lens_correction.clone(),
        _ => None,
    };
    let header = Header {
        version: FORMAT_VERSION,
        generation: inner.cache_generation.clone(),
        variant_id: file.variant_id,
        file_id: loaded.file.file_id,
        file_revision: loaded.file.revision,
        sensor_size: a1.sensor_size,
        sensor_extent: a1.sensor_extent,
        default_crop: a1.default_crop,
        orientation: a1.orientation,
        scene_referred: a1.input_kind == InputKind::SceneReferred,
        lens_correction,
        info: loaded.info,
        metadata: loaded.metadata,
        render_deps: loaded.render_deps,
        encode_max: ENCODE_MAX,
    };
    let bytes = encode(&header, &a1.image)?;
    let dir = dir_of(inner);
    fs::create_dir_all(&dir).map_err(|e| ApiError::io(&dir, e))?;
    let target = path_of(inner, file.variant_id);
    write_atomically(
        &target,
        ConflictPolicy::Overwrite,
        &ProtectedFiles::new(),
        |f| {
            f.write_all(&bytes)
                .map_err(|e| genzo_media::MediaError::Io {
                    path: Some(target.clone()),
                    source: e,
                })
        },
    )?;
    Ok(bytes.len() as u64)
}

/// カタログにない写真のスマートプレビューを消す（消した数。失敗は読み飛ばす）。開いているカタログの分の
/// フォルダだけを見る（別のカタログのものには触らない）。
fn sweep_orphans(inner: &Inner) -> u64 {
    let Ok(entries) = fs::read_dir(dir_of(inner)) else {
        return 0;
    };
    let Ok(ids) = inner.with_catalog(|c| c.all_variant_ids()) else {
        return 0;
    };
    let known: std::collections::HashSet<String> = ids.iter().map(|v| v.to_string()).collect();
    let mut removed = 0;
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("gzsp") {
            continue;
        }
        let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
        if !known.contains(stem) && remove_file(&p) {
            removed += 1;
        }
    }
    removed
}

/// ファイルを消す（消せたか。もともとなければ `false`）。
fn remove_file(path: &Path) -> bool {
    fs::remove_file(path).is_ok()
}

impl Core {
    /// 選んだ写真のスマートプレビューを作る（モジュールの doc。既にあれば作り直す）。元のファイルが要る。
    ///
    /// 写真ごとの失敗は結果に入れて続ける。1 枚ごとに RAW の展開とセンサー処理をするので、画面は少しずつ
    /// 呼ぶ（進み具合を見せるため）。
    pub fn build_smart_previews(
        &self,
        variant_ids: &[VariantId],
    ) -> Result<SmartPreviewBuildReport, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let mut report = SmartPreviewBuildReport::default();
        for &id in variant_ids {
            let file = match inner.with_catalog_api(|c| variant_file(c, id)) {
                Ok(f) => f,
                Err(e) => {
                    report.failed.push(SmartPreviewFailure {
                        variant_id: id,
                        name: String::new(),
                        message: e.to_string(),
                    });
                    continue;
                }
            };
            if file.kind == AssetKind::Video {
                report.skipped_videos += 1;
                continue;
            }
            match build_one(inner, &file) {
                Ok(n) => {
                    report.built += 1;
                    report.bytes += n;
                }
                Err(e) => report.failed.push(SmartPreviewFailure {
                    variant_id: id,
                    name: file.name.clone(),
                    message: e.to_string(),
                }),
            }
        }
        Ok(report)
    }

    /// 選んだ写真のスマートプレビューがあるか（大きさも返す）。
    pub fn smart_preview_status(
        &self,
        variant_ids: &[VariantId],
    ) -> Result<Vec<SmartPreviewStatus>, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        Ok(variant_ids
            .iter()
            .map(|&variant_id| {
                let meta = fs::metadata(path_of(inner, variant_id))
                    .ok()
                    .filter(|m| m.is_file());
                SmartPreviewStatus {
                    variant_id,
                    exists: meta.is_some(),
                    bytes: meta.map_or(0, |m| m.len()),
                }
            })
            .collect())
    }

    /// 選んだ写真のスマートプレビューを消す（消した数）。カタログにない写真のものも一緒に消す。
    /// 元のファイル・現像設定は変えない。
    pub fn discard_smart_previews(&self, variant_ids: &[VariantId]) -> Result<u64, ApiError> {
        let inner = &self.inner;
        inner.check_open()?;
        let mut removed = 0;
        for &id in variant_ids {
            if remove_file(&path_of(inner, id)) {
                removed += 1;
            }
        }
        Ok(removed + sweep_orphans(inner))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_round_trip_within_the_step() {
        for v in [0.0f32, 0.001, 0.18, 1.0, 4.0, 15.9] {
            let back = decode_value(encode_value(v), ENCODE_MAX);
            // 量子化の幅は値に応じて広がる（平方根の符号化）。
            let tol = (2.0 * (v * ENCODE_MAX).sqrt() + 1.0) / 65535.0;
            assert!((back - v).abs() <= tol, "{v} → {back}");
        }
        assert_eq!(encode_value(-0.5), 0);
        assert_eq!(encode_value(f32::NAN), 0);
        assert_eq!(encode_value(100.0), 65535);
        assert_eq!(decode_value(65535, ENCODE_MAX), ENCODE_MAX);
    }

    #[test]
    fn broken_files_are_rejected() {
        assert!(decode(b"").is_err());
        assert!(decode(b"GZSP1\n\x05\x00").is_err());
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(decode(&bytes).is_err());
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&2u32.to_le_bytes());
        bytes.extend_from_slice(b"{}");
        assert!(decode(&bytes).is_err());
    }

    #[test]
    fn each_cache_generation_has_its_own_folder() {
        let a = dir_name("aaaa");
        assert_eq!(a, dir_name("aaaa"));
        assert_ne!(a, dir_name("aaab"));
        // パスの区切りなどが入った値でも、フォルダの名前は 16 進数だけ。
        let odd = dir_name("../x\\y");
        assert_eq!(odd.len(), 32);
        assert!(odd.bytes().all(|b| b.is_ascii_hexdigit()));
    }
}
