//! 縮小した段階 A1 の画像を入力にする（スマートプレビュー。PRV-05。`SourceImage::Reduced`）テスト。
//!
//! - 元の RAW から作った A1 を入力にすると、同じ長辺のプレビューは元の RAW から描いたものとビット単位で同じ
//!   （段階 B・C は同じ A1 から同じ計算をする）。
//! - 座標系（S の寸法・既定の切り抜き・向き）と、フル解像度の出力の寸法は元の写真と同じ。
//! - センサー処理の設定（WB など）は計算し直さない（作ったときのまま）。

mod common;

use std::sync::Arc;

use common::*;
use genzo_model::{CropRect, DevelopSettings, FileId, Orientation, RenderQuality};
use genzo_pipeline::{NeverCancel, PhotoSource, Roi, SourceId, SourceImage};

fn edited() -> DevelopSettings {
    let mut s = DevelopSettings {
        exposure_ev: 0.4,
        ..DevelopSettings::default()
    };
    rotate_and_crop(
        &mut s,
        3.0,
        CropRect {
            left: 0.1,
            top: 0.15,
            right: 0.8,
            bottom: 0.75,
        },
    );
    s
}

#[test]
fn a_reduced_source_renders_the_same_preview_and_keeps_the_frames() {
    let raw = raw_oriented(&wavy_scene(240, 160), Orientation::Rotate90Cw);
    let source = raw_source(raw);
    let e = engine(120, 64);
    let s = edited();
    let a1 = e.sensor_a1(&source, &s, RenderQuality::Final, 120).unwrap();
    assert!(a1.image.width().max(a1.image.height()) <= 120);

    let reduced = PhotoSource::new(
        SourceId::new(FileId::new(2), 1),
        SourceImage::Reduced(Arc::clone(&a1)),
    )
    .unwrap();
    assert_eq!(reduced.frames().unwrap(), source.frames().unwrap());
    assert_eq!(reduced.image.sensor_size(), source.image.sensor_size());
    assert_eq!(reduced.image.input_kind(), source.image.input_kind());
    // 簡易品質を頼んでも最終品質（センサー処理がない）。
    assert_eq!(
        reduced.effective_quality(RenderQuality::Draft),
        RenderQuality::Final
    );

    // 同じ長辺のプレビューはビット単位で同じ。
    let want = e
        .render_preview(&source, &s, RenderQuality::Final, 120)
        .unwrap();
    let got = e
        .render_preview(&reduced, &s, RenderQuality::Final, 120)
        .unwrap();
    assert_eq!(got.b3.roi, want.b3.roi);
    assert_bitwise_eq(&got.b3.image, &want.b3.image, "同じ長辺のプレビュー");

    // 小さい長辺では縮小する（寸法は元の RAW から描いたものと同じ）。大きい長辺では拡大しない。
    let small_want = e
        .render_preview(&source, &s, RenderQuality::Final, 60)
        .unwrap();
    let small = e
        .render_preview(&reduced, &s, RenderQuality::Final, 60)
        .unwrap();
    assert_eq!(small.b3.roi, small_want.b3.roi);
    let big = e
        .sensor_a1(&reduced, &s, RenderQuality::Final, 4000)
        .unwrap();
    assert_eq!(big.image.dimensions(), a1.image.dimensions());
    assert_eq!(big.sensor_extent, a1.sensor_extent);

    // センサー処理の設定は計算し直さない（WB を変えても A1 は同じ）。
    let mut wb = s.clone();
    custom_wb(&mut wb, 3200.0, 20.0);
    let a1_wb = e
        .sensor_a1(&reduced, &wb, RenderQuality::Final, 120)
        .unwrap();
    assert_bitwise_eq(&a1_wb.image, &a1.image, "WB を変えた A1");

    // フル解像度の出力の寸法は元の写真と同じで、等倍の範囲も描ける（縮小した画像からの拡大）。
    let job = e.full_resolution(&reduced, &s).unwrap();
    let want_job = e.full_resolution(&source, &s).unwrap();
    assert_eq!(job.output_size(), want_job.output_size());
    let (w, h) = job.output_size();
    let region = Roi::new((w / 4) as i32, (h / 4) as i32, w / 2, h / 2);
    let r = e
        .render_region(&reduced, &s, region, None, &NeverCancel)
        .unwrap();
    let full = e
        .render_region(&source, &s, region, None, &NeverCancel)
        .unwrap();
    assert_eq!(r.b3.roi, full.b3.roi);
    assert_eq!(r.full_size, full.full_size);
    // 滑らかなシーンなので、拡大したものは元の描画に近い（平均の差が小さい）。
    let (a, b) = (r.b3.image.as_flat(), full.b3.image.as_flat());
    let mean = a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f32>() / a.len() as f32;
    assert!(mean < 0.03, "平均の差 {mean}");
    assert!(a.iter().all(|v| v.is_finite()));
}

#[test]
fn a_reduced_source_is_validated() {
    let raw = raw_from(&wavy_scene(64, 48));
    let source = raw_source(raw);
    let e = engine(32, 64);
    let a1 = e
        .sensor_a1(
            &source,
            &DevelopSettings::default(),
            RenderQuality::Final,
            32,
        )
        .unwrap();
    let id = SourceId::new(FileId::new(3), 1);
    let mut bad = (*a1).clone();
    bad.sensor_extent = (f64::NAN, 10.0);
    assert!(PhotoSource::new(id, SourceImage::Reduced(Arc::new(bad))).is_err());
    let mut bad = (*a1).clone();
    bad.sensor_extent.0 = f64::from(a1.sensor_size.0) + 1.0;
    assert!(PhotoSource::new(id, SourceImage::Reduced(Arc::new(bad))).is_err());
    assert!(PhotoSource::new(id, SourceImage::Reduced(a1)).is_ok());
}
