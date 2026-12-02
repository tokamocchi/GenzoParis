//! スマートプレビュー（PRV-05）の結合テスト: 作る → 元のファイルを外す → スマートプレビューで現像する →
//! 消す → 元のファイルを戻す。

mod common;

use common::{Env, all_items, by_name, import, write_jpeg};
use genzo_api::{ApiError, Command, Response};

fn mean_abs_diff(a: &[f32], b: &[f32]) -> f32 {
    assert_eq!(a.len(), b.len());
    a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f32>() / a.len() as f32
}

#[test]
fn develop_works_from_a_smart_preview_while_the_original_is_away() {
    let env = Env::new();
    let original = env.photos.join("A.jpg");
    write_jpeg(&original, (320, 240), 3, None);
    let core = env.open();
    import(&core, &env.photos);
    let a = by_name(&all_items(&core), "A.jpg").variant_id;

    // 元のファイルから描いたプレビュー（比べる基準）。
    let state = core.open_develop(a).unwrap();
    assert!(!state.source.smart_preview);
    core.render_develop().unwrap();
    let want = core.develop_frame().unwrap().b3.image.clone();
    core.close_develop().unwrap();

    // 作る（JSON のコマンドで）。
    let c: Command = serde_json::from_value(serde_json::json!({
        "type": "build_smart_previews", "variant_ids": [a]
    }))
    .unwrap();
    let Response::SmartPreviewsBuilt(r) = core.execute(c).unwrap() else {
        panic!("応答の種類が違う");
    };
    assert_eq!((r.built, r.skipped_videos), (1, 0));
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert!(r.bytes > 0);
    let status = core.smart_preview_status(&[a]).unwrap();
    assert!(status[0].exists);
    assert_eq!(status[0].bytes, r.bytes);

    // 元のファイルを外す（オフラインのドライブの代わり）。
    let away = env.dir.path().join("away.jpg");
    std::fs::rename(&original, &away).unwrap();

    // スマートプレビューで開ける。描いたものは元のファイルからのものとほぼ同じ（16 ビットの丸めだけ）。
    let state = core.open_develop(a).unwrap();
    assert!(state.source.smart_preview);
    assert_eq!((state.source.width, state.source.height), (320, 240));
    core.render_develop().unwrap();
    let got = core.develop_frame().unwrap().b3.image.clone();
    assert_eq!(got.dimensions(), want.dimensions());
    let d = mean_abs_diff(got.as_flat(), want.as_flat());
    assert!(d < 1e-3, "平均の差 {d}");

    // 設定を変えると描き直され、保存される。
    let mut s = state.settings.clone();
    s.exposure_ev = 1.0;
    core.set_settings(&s, false).unwrap();
    core.render_develop().unwrap();
    let brighter = core.develop_frame().unwrap().b3.image.clone();
    let sum = |i: &genzo_pipeline::RgbImage| i.as_flat().iter().sum::<f32>();
    assert!(sum(&brighter) > sum(&got) * 1.2);
    core.flush_develop().unwrap();
    // WB のスポイトは使えない。
    assert!(matches!(
        core.white_balance_at(a, 0.5, 0.5, None),
        Err(ApiError::InvalidArgument(_))
    ));
    core.close_develop().unwrap();

    // 消すと、元のファイルがない間は開けない。
    assert_eq!(core.discard_smart_previews(&[a]).unwrap(), 1);
    assert!(!core.smart_preview_status(&[a]).unwrap()[0].exists);
    assert!(matches!(
        core.open_develop(a),
        Err(ApiError::FileAccess { .. })
    ));
    // 元のファイルがないと作れない（失敗として数える）。
    let r = core.build_smart_previews(&[a]).unwrap();
    assert_eq!(r.built, 0);
    assert_eq!(r.failed.len(), 1);
    assert_eq!(r.failed[0].name, "A.jpg");

    // 元のファイルを戻すと、元のファイルで開く（保存した設定のまま）。
    std::fs::rename(&away, &original).unwrap();
    let state = core.open_develop(a).unwrap();
    assert!(!state.source.smart_preview);
    assert_eq!(state.settings.exposure_ev, 1.0);
    core.close_develop().unwrap();
}

#[test]
fn reopening_the_same_photo_switches_to_the_original_once_it_is_back() {
    let env = Env::new();
    let original = env.photos.join("A.jpg");
    write_jpeg(&original, (64, 48), 2, None);
    let core = env.open();
    import(&core, &env.photos);
    let a = by_name(&all_items(&core), "A.jpg").variant_id;
    assert_eq!(core.build_smart_previews(&[a]).unwrap().built, 1);
    let away = env.dir.path().join("away.jpg");
    std::fs::rename(&original, &away).unwrap();
    let state = core.open_develop(a).unwrap();
    assert!(state.source.smart_preview);
    let mut s = state.settings.clone();
    s.exposure_ev = 0.5;
    core.set_settings(&s, false).unwrap();
    // 元のファイルがない間は、開き直してもスマートプレビューのまま。
    assert!(core.open_develop(a).unwrap().source.smart_preview);
    // 元のファイルが戻ったら、閉じずに同じ写真を開き直すだけで、元のファイルに替わる（変更は残る）。
    std::fs::rename(&away, &original).unwrap();
    let state = core.open_develop(a).unwrap();
    assert!(!state.source.smart_preview);
    assert_eq!(state.settings.exposure_ev, 0.5);
    core.render_develop().unwrap();
    core.close_develop().unwrap();
}

#[test]
fn a_stale_or_broken_smart_preview_is_not_used() {
    let env = Env::new();
    let original = env.photos.join("A.jpg");
    write_jpeg(&original, (64, 48), 1, None);
    let core = env.open();
    import(&core, &env.photos);
    let a = by_name(&all_items(&core), "A.jpg").variant_id;
    assert_eq!(core.build_smart_previews(&[a]).unwrap().built, 1);
    // カタログ（キャッシュの世代）ごとのフォルダの下に置く。
    let root = env.dir.path().join("data").join("smart-previews");
    let folders: Vec<_> = std::fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(folders.len(), 1);
    assert!(folders[0].is_dir());
    let file = folders[0].join(format!("{a}.gzsp"));
    assert!(file.is_file());
    // 壊れたファイルは使わない（元のファイルがなければ開けない）。
    std::fs::write(&file, b"GZSP1\nbroken").unwrap();
    std::fs::remove_file(&original).unwrap();
    assert!(matches!(
        core.open_develop(a),
        Err(ApiError::FileAccess { .. })
    ));
}
