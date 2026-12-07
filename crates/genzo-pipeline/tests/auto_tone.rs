//! 自動補正（DEV-32。[`genzo_pipeline::Engine::auto_tone`]）のエンジンの結合テスト: 今の値によらない、
//! 暗い写真は露光量を上げる（すべては戻さない）、切り抜いた範囲で決める、適用すると暗い写真の中間調が表示の
//! 中間グレーに近づく、RAW 以外の入力、白のない明るめの写真は明るくしない。

mod common;

use std::sync::Arc;

use common::{busy_scene, engine, raw_from, raw_source};
use genzo_model::{CropRect, DevelopSettings, FileId, Orientation, RenderQuality};
use genzo_pipeline::engine::{OutputTarget, PreviewRequest};
use genzo_pipeline::{
    AutoToneValues, PhotoSource, SourceId, SourceImage, working_image_from_encoded,
};
use genzo_testkit::image::FloatImage;

/// 中間調の広い、ふつうの明るさのシーン（カメラ RGB。中立）: 左から右へ暗→明の段階（中央値は 0.06 前後）、
/// 上の帯に黒と白の点。
fn ramp_scene(w: u32, h: u32, scale: f32) -> FloatImage {
    const STEPS: [f32; 10] = [0.006, 0.012, 0.025, 0.04, 0.06, 0.09, 0.14, 0.22, 0.36, 0.6];
    FloatImage::from_rgb_fn(w, h, |x, y| {
        let v = if y < h / 16 {
            if x < w / 2 { 0.002 } else { 0.9 }
        } else {
            STEPS[(x * 10 / w).min(9) as usize]
        };
        [(v * scale).min(0.98); 3]
    })
    .unwrap()
}

/// 表示（sRGB）のルマのヒストグラムの中央値の階級。
fn display_median(e: &genzo_pipeline::Engine, source: &PhotoSource, s: &DevelopSettings) -> usize {
    let r = e
        .render_preview_with(
            source,
            s,
            &PreviewRequest::new(RenderQuality::Final, 160)
                .with_output(OutputTarget::assumed_srgb_display().unwrap())
                .with_histogram(),
        )
        .unwrap();
    let h = r.histogram.unwrap();
    let half = h.pixel_count.div_ceil(2);
    let mut acc = 0;
    for (i, c) in h.luma.iter().enumerate() {
        acc += c;
        if acc >= half {
            return i;
        }
    }
    255
}

#[test]
fn auto_tone_does_not_depend_on_the_current_tone_values_and_lifts_dark_photos() {
    let e = engine(160, 64);
    let normal = raw_source(raw_from(&ramp_scene(240, 160, 1.0)));
    let dark = PhotoSource::new(
        SourceId::new(FileId::new(2), 1),
        SourceImage::Raw(Arc::new(raw_from(&ramp_scene(240, 160, 0.25)))),
    )
    .unwrap();
    let s = DevelopSettings::default();
    let a = e.auto_tone(&normal, &s, 160).unwrap();
    assert!(a.stats.samples > 0);
    assert!(
        a.stats.black_log2 < a.stats.median_log2 && a.stats.median_log2 < a.stats.white_log2,
        "{a:?}"
    );
    // 今の露光量・コントラスト・トーン（ローカル補正のない設定）によらず同じ値。
    let mut busy = s.clone();
    busy.exposure_ev = 2.0;
    busy.contrast = -60.0;
    busy.tone.highlights = -100.0;
    busy.tone.blacks = 70.0;
    assert_eq!(e.auto_tone(&normal, &busy, 160).unwrap(), a);
    // 2 段暗い写真は、代表の明るさが 2 段暗く、露光量が多い（不足の一部だけ。すべては戻さない）。
    let d = e.auto_tone(&dark, &s, 160).unwrap();
    eprintln!("ふつう {a:?}\n暗い {d:?}");
    assert!(
        (d.stats.median_log2 - (a.stats.median_log2 - 2.0)).abs() < 0.2,
        "{a:?} / {d:?}"
    );
    assert!(
        a.stats.shadow_log2 < a.stats.median_log2 && a.stats.median_log2 < a.stats.highlight_log2,
        "{a:?}"
    );
    assert_eq!(a.values.exposure_ev, 0.0, "{a:?}");
    assert!(
        d.values.exposure_ev > 0.8 && d.values.exposure_ev < 2.0,
        "{d:?}"
    );
    assert!(d.values.shadows > a.values.shadows, "{a:?} / {d:?}");
    // 適用すると、ふつうの写真の表示のルマの中央値は中間グレー（sRGB の 8bit で 118）の近くのままで、暗い写真は
    // 中間グレーに近づく（超えない）。
    let before = display_median(&e, &normal, &s);
    let mut applied = s.clone();
    a.values.apply(&mut applied);
    let after = display_median(&e, &normal, &applied);
    eprintln!("ふつう: 中央値の階級 {before} → {after}");
    assert!(
        (90..=150).contains(&after) && after.abs_diff(before) <= 20,
        "{before} → {after} ({a:?})"
    );
    let before = display_median(&e, &dark, &s);
    let mut applied = s.clone();
    d.values.apply(&mut applied);
    let after = display_median(&e, &dark, &applied);
    eprintln!("暗い: 中央値の階級 {before} → {after}");
    assert!(before < 60, "{before}");
    assert!(
        after >= before + 25 && after <= 130,
        "{before} → {after} ({d:?})"
    );
}

#[test]
fn auto_tone_uses_the_cropped_area() {
    let e = engine(160, 64);
    let source = raw_source(raw_from(&busy_scene(240, 160)));
    let s = DevelopSettings::default();
    let whole = e.auto_tone(&source, &s, 160).unwrap();
    // グレーの段階の区画（左の 1/4）だけに切り抜くと、代表の明るさが変わる。
    let mut cropped = s.clone();
    cropped.geometry.crop = CropRect {
        left: 0.0,
        top: 0.0,
        right: 0.25,
        bottom: 1.0,
    };
    let part = e.auto_tone(&source, &cropped, 160).unwrap();
    assert_ne!(whole.stats, part.stats);
    assert!(part.stats.samples < whole.stats.samples);
    // 回転して切り抜いても求められる（表示で塗る画素は数えない）。
    let mut rotated = s.clone();
    rotated.geometry.angle_deg = 10.0;
    let r = e.auto_tone(&source, &rotated, 160).unwrap();
    assert!(r.stats.samples > 0);
}

#[test]
fn auto_tone_works_for_display_referred_input() {
    let e = engine(64, 64);
    let (w, h) = (48u32, 32u32);
    let make = |level: u8| {
        let mut bytes = Vec::new();
        for y in 0..h {
            for x in 0..w {
                // 上の 2 行に黒と白、ほかは一定の明るさ。
                let v = if y < 2 {
                    if x < w / 2 { 4 } else { 250 }
                } else {
                    level
                };
                bytes.extend_from_slice(&[v, v, v]);
            }
        }
        let enc = genzo_pipeline::input::encoded_from_u8(&bytes).unwrap();
        let image = working_image_from_encoded(w, h, &enc, None).unwrap();
        PhotoSource::new(
            SourceId::new(FileId::new(i64::from(level)), 1),
            SourceImage::Working {
                image: Arc::new(image),
                orientation: Orientation::Normal,
            },
        )
        .unwrap()
    };
    let s = DevelopSettings::default();
    // 中間グレー（sRGB の 118）の JPEG は、何も変えない。
    let fine = e.auto_tone(&make(118), &s, 64).unwrap();
    assert_eq!(fine.values, AutoToneValues::default(), "{fine:?}");
    // 暗い JPEG（sRGB の 50）は、白の点（上の行の白）が白飛びしない範囲で露光量を上げ、シャドウを上げる。
    let dark = e.auto_tone(&make(50), &s, 64).unwrap();
    // 明るい JPEG（sRGB の 200。白飛びはない）は、露光量を下げない（白い壁・雪の写真を灰色にしない）。白レベルも
    // 上げない。
    let bright = e.auto_tone(&make(200), &s, 64).unwrap();
    eprintln!("中間 {fine:?}\n暗い {dark:?}\n明るい {bright:?}");
    assert!(
        dark.values.exposure_ev > 0.0 && dark.values.shadows > 0.0,
        "{dark:?}"
    );
    assert_eq!(bright.values, AutoToneValues::default(), "{bright:?}");
}

/// 白のない、明るめの写真（ベージュの壁の前の、髪の黒い人物。sRGB の 190 の面と 12 の面）は、RAW でも RAW 以外でも
/// 明るくしない（前の方式では、いちばん明るい部分が白になるまで露光量・白レベルを上げていた）。
#[test]
fn auto_tone_leaves_a_well_exposed_photo_without_whites_alone() {
    let e = engine(96, 64);
    let s = DevelopSettings::default();
    let (w, h) = (96u32, 64u32);
    // 右下の 1 割が髪（暗い）、ほかは壁（明るい。少しだけ明暗がある）。
    let hair = |x: u32, y: u32| x >= w * 2 / 3 && y >= h * 7 / 10;
    let mut bytes = Vec::new();
    for y in 0..h {
        for x in 0..w {
            let v = if hair(x, y) {
                12
            } else {
                180 + (x * 16 / w) as u8
            };
            bytes.extend_from_slice(&[v, v, v]);
        }
    }
    let enc = genzo_pipeline::input::encoded_from_u8(&bytes).unwrap();
    let image = working_image_from_encoded(w, h, &enc, None).unwrap();
    let jpeg = PhotoSource::new(
        SourceId::new(FileId::new(7), 1),
        SourceImage::Working {
            image: Arc::new(image),
            orientation: Orientation::Normal,
        },
    )
    .unwrap();
    let j = e.auto_tone(&jpeg, &s, 96).unwrap();
    // 同じ見た目になる RAW（シーンの輝度。表示の約 0.47〜0.55 は、シーンの約 0.17〜0.21）。
    let scene = FloatImage::from_rgb_fn(w, h, |x, y| {
        if hair(x, y) {
            [0.006; 3]
        } else {
            [0.17 + 0.04 * x as f32 / w as f32; 3]
        }
    })
    .unwrap();
    let raw = raw_source(raw_from(&scene));
    let r = e.auto_tone(&raw, &s, 96).unwrap();
    eprintln!("RAW 以外 {j:?}\nRAW {r:?}");
    for (name, pick) in [("RAW 以外", j), ("RAW", r)] {
        let v = pick.values;
        assert_eq!(
            (v.exposure_ev, v.contrast, v.highlights, v.shadows, v.whites),
            (0.0, 0.0, 0.0, 0.0, 0.0),
            "{name}: {pick:?}"
        );
        assert!((-40.0..=0.0).contains(&v.blacks), "{name}: {pick:?}");
    }
}

/// 一様な灰色（シーンの 0.18）の写真: 中央値は中間より明るく、白飛びもないので、露光量は変えない。範囲が狭い写真
/// として扱われ（コントラストは上限の +20）、白・黒の点は目標から遠いので、白レベル・黒レベルは動かさない
/// （genzo-api の `tests/ui_commands.rs` の、合成の DNG での確認と同じ形）。
#[test]
fn auto_tone_on_a_uniform_gray_photo_only_adds_a_little_contrast() {
    let e = engine(96, 64);
    let scene = FloatImage::from_rgb_fn(96, 64, |_, _| [0.18; 3]).unwrap();
    let source = raw_source(raw_from(&scene));
    let r = e
        .auto_tone(&source, &DevelopSettings::default(), 96)
        .unwrap();
    eprintln!("一様な灰色 {r:?}");
    assert!(
        (r.stats.white_log2 - r.stats.black_log2).abs() < 0.2
            && (r.stats.median_log2 - 0.18f32.log2()).abs() < 0.2,
        "{r:?}"
    );
    assert_eq!(
        r.values,
        AutoToneValues {
            contrast: 20.0,
            ..AutoToneValues::default()
        },
        "{r:?}"
    );
}
