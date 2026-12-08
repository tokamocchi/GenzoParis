//! M4（UI）のために足したコマンドの結合テスト: 絞り込みの候補（[`genzo_api::Core::facets`]）、
//! 切り抜きの編集中の表示（[`genzo_api::Core::set_develop_view`]）とフル解像度の出力の寸法
//! （[`genzo_api::FrameInfo::output_width`]）、描画が実際に使う切り抜き（[`genzo_api::Core::constrain_crop`]）、
//! WB のスポイト（DEV-03。[`genzo_api::Core::white_balance_at`]）、自動補正（DEV-32。
//! [`genzo_api::Core::auto_tone`]）、カタログの構造（ORG-07。[`genzo_api::Core::catalog_schema`]）。

mod common;

use std::path::Path;

use common::{Env, WAIT_LIMIT, all_items, by_name, exif, hashes, import, write_jpeg};
use genzo_api::{
    ApiError, Core, DevelopSettings, FrameInfo, RegionRequest, RegionSpace, RenderBackend,
    SearchFilter, SearchSort, VariantId,
};
use genzo_model::{CropRect, WhiteBalance};

/// 設定を変えて、その世代のプレビューを待つ。
fn render(core: &Core, s: &DevelopSettings) -> FrameInfo {
    let g = core.set_settings(s, false).unwrap();
    wait_frame(core, g)
}

fn wait_frame(core: &Core, generation: u64) -> FrameInfo {
    let f = core
        .wait_for_frame(generation, WAIT_LIMIT)
        .unwrap()
        .expect("描けている");
    assert!(f.generation >= generation);
    f
}

/// 表示範囲の描画（出力座標の左上の小さな範囲）が報告する、出力の画像全体の寸法。
fn region_full_size(core: &Core, v: VariantId) -> (u32, u32) {
    let r = core
        .render_region(&RegionRequest {
            variant_id: v,
            space: RegionSpace::Output,
            x: 0.0,
            y: 0.0,
            width: 16.0,
            height: 16.0,
            scale: 1.0,
        })
        .unwrap();
    (r.info.full_width, r.info.full_height)
}

fn rotated_crop(angle: f32, crop: CropRect) -> DevelopSettings {
    let mut s = DevelopSettings::default();
    s.geometry.angle_deg = angle;
    s.geometry.crop = crop;
    s
}

/// 絞り込みの候補の値は検索の条件にそのまま渡して一致し、件数は asset の数（仮想コピーは数えない）。
/// JSON のコマンドでも同じ形で返す。
#[test]
fn facets_list_values_usable_in_filters() {
    let env = Env::new();
    let with_lens = |lens: &str| {
        let mut e = exif(Some("2024-05-01 10:00:00"), None, None);
        e.lens_model = Some(lens.to_owned());
        e
    };
    write_jpeg(
        &env.photos.join("A.jpg"),
        (32, 24),
        1,
        Some(&with_lens("Lens A")),
    );
    write_jpeg(
        &env.photos.join("B.jpg"),
        (32, 24),
        2,
        Some(&with_lens("Lens B")),
    );
    // カメラ・レンズの分からない写真（候補にしない）。
    write_jpeg(&env.photos.join("C.jpg"), (32, 24), 3, None);
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    core.create_virtual_copy(by_name(&items, "A.jpg").variant_id, None)
        .unwrap();

    let facets = core.facets().unwrap();
    let pairs = |v: &[genzo_api::FacetValue]| -> Vec<(String, u64)> {
        v.iter().map(|f| (f.value.clone(), f.count)).collect()
    };
    assert_eq!(
        pairs(&facets.cameras),
        vec![("GenzoTest Synthetic".to_owned(), 2)]
    );
    assert_eq!(
        pairs(&facets.lenses),
        vec![("Lens A".to_owned(), 1), ("Lens B".to_owned(), 1)]
    );
    assert!(facets.codecs.is_empty());

    let count = |filter: SearchFilter| core.search(&filter, SearchSort::default()).unwrap().count;
    let camera = facets.cameras[0].value.clone();
    assert_eq!(
        count(SearchFilter {
            cameras: Some(vec![camera.clone()]),
            masters_only: true,
            ..Default::default()
        }),
        facets.cameras[0].count
    );
    assert_eq!(
        count(SearchFilter {
            cameras: Some(vec![camera]),
            ..Default::default()
        }),
        3,
        "仮想コピーを含めた variant の数は、asset の数より多い"
    );
    assert_eq!(
        count(SearchFilter {
            lenses: Some(vec!["Lens A".to_owned()]),
            ..Default::default()
        }),
        2
    );

    let json: serde_json::Value =
        serde_json::from_str(&core.execute_json(r#"{"type":"facets"}"#)).unwrap();
    assert_eq!(json["ok"]["type"], "facets");
    assert_eq!(
        json["ok"]["cameras"],
        serde_json::json!([{"value": "GenzoTest Synthetic", "count": 2}])
    );
    assert_eq!(json["ok"]["codecs"], serde_json::json!([]));
    core.close().unwrap();
}

/// カタログの構造（ORG-07）: 表・列・公開ビュー・作った SQL を返す。JSON のコマンドでも同じ形。
#[test]
fn catalog_schema_lists_tables_and_public_views() {
    let env = Env::new();
    write_jpeg(&env.photos.join("A.jpg"), (32, 24), 1, None);
    let core = env.open();
    import(&core, &env.photos);
    let schema = core.catalog_schema().unwrap();
    assert_eq!(
        schema.schema_version,
        core.catalog_stats().unwrap().schema_version
    );
    assert_eq!(schema.application_id, genzo_catalog::CATALOG_APPLICATION_ID);
    // 版 7 で photo_collections_v1（LIB-10）、版 9 で photo_stacks_v1（LIB-12）、版 10 で photo_files_v1
    // （ORG-03・IMP-06）を足した。
    assert_eq!(
        schema.public_views,
        vec![
            "photos_v1",
            "photo_keywords_v1",
            "photo_collections_v1",
            "photo_stacks_v1",
            "photo_files_v1"
        ]
    );
    let photos = schema
        .tables
        .iter()
        .find(|t| t.name == "photos_v1")
        .unwrap();
    assert_eq!(photos.kind, "view");
    assert!(photos.columns.iter().any(|c| c.name == "file_name"));
    let variant = schema.tables.iter().find(|t| t.name == "variant").unwrap();
    assert!(
        variant
            .columns
            .iter()
            .any(|c| c.name == "rating" && c.not_null)
    );
    assert!(schema.objects.iter().any(|o| o.kind == "index"
        && o.name == "asset_captured_at"
        && o.sql.starts_with("CREATE INDEX")));
    let json: serde_json::Value =
        serde_json::from_str(&core.execute_json(r#"{"type":"catalog_schema"}"#)).unwrap();
    assert_eq!(json["ok"]["type"], "catalog_schema");
    assert_eq!(json["ok"]["public_views"][0], "photos_v1");
    core.close().unwrap();
}

/// 切り抜きの編集中の表示: 切り抜く前の全体（G の外接矩形）を描き、設定・履歴は変えない。開き直すと
/// 元に戻る。プレビューのフル解像度の出力の寸法は、表示範囲の描画の座標の格子と同じ。
#[test]
fn develop_view_and_output_size_follow_region_rendering() {
    let env = Env::new();
    // プレビュー（長辺 2560）より大きい写真（フル解像度とプレビューの格子が違う。デバッグビルドでも
    // 時間がかからないよう、細長くする）。
    write_jpeg(&env.photos.join("BIG.jpg"), (2600, 400), 4, None);
    write_jpeg(&env.photos.join("OTHER.jpg"), (64, 48), 5, None);
    let before = hashes(&env.photos);
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let v = by_name(&items, "BIG.jpg").variant_id;
    assert!(matches!(
        core.set_develop_view(true),
        Err(ApiError::NoDevelopSession)
    ));
    core.open_develop(v).unwrap();

    // 切り抜き・回転なし: 出力はフル解像度の画像そのもの、プレビューは縮小。
    let f = render(&core, &DevelopSettings::default());
    assert!(!f.uncropped);
    assert_eq!((f.output_width, f.output_height), (2600, 400));
    assert_eq!(f.width, 2560);
    assert_eq!(region_full_size(&core, v), (2600, 400));

    // 回転と切り抜き。
    let s = rotated_crop(
        6.0,
        CropRect {
            left: 0.1,
            top: 0.2,
            right: 0.6,
            bottom: 0.9,
        },
    );
    let cropped = render(&core, &s);
    assert!(!cropped.uncropped);
    let out = (cropped.output_width, cropped.output_height);
    assert!(
        out.0 > 0 && out.0 < 2600 && out.1 > 0 && out.1 < 400,
        "{out:?}"
    );
    assert_eq!(region_full_size(&core, v), out);
    core.flush_develop().unwrap();
    let history = core.history(v).unwrap().len();

    // 切り抜く前の全体の表示。
    let g = core.set_develop_view(true).unwrap();
    assert!(g > cropped.generation, "描き直す");
    let whole = wait_frame(&core, g);
    assert!(whole.uncropped);
    assert_eq!(
        whole.backend,
        RenderBackend::Cpu,
        "GPU 版はまだ対応していない"
    );
    assert!(whole.width > cropped.width && whole.height > cropped.height);
    let full = (whole.output_width, whole.output_height);
    assert!(full.0 > 2600 && full.1 > 400, "回転した外接矩形: {full:?}");
    assert_eq!(region_full_size(&core, v), full);
    // 回転で画像の外になった四隅は黒で塗り、ヒストグラムに数えない。
    let px = core.develop_frame().unwrap();
    assert!(px.info.uncropped);
    assert_eq!(&px.display_rgb8[..3], &[0, 0, 0]);
    assert!(whole.histogram.pixel_count < u64::from(whole.width) * u64::from(whole.height));
    // 同じ値なら描き直さない。
    assert_eq!(core.set_develop_view(true).unwrap(), whole.generation);
    // 設定・履歴は変わらない。
    let state = core.develop_state().unwrap().unwrap();
    assert_eq!(state.settings.geometry, s.geometry);
    assert!(!state.dirty);
    assert_eq!(core.history(v).unwrap().len(), history);
    // JSON のコマンド。
    let json: serde_json::Value = serde_json::from_str(
        &core.execute_json(r#"{"type":"set_develop_view","uncropped":false}"#),
    )
    .unwrap();
    assert_eq!(json["ok"]["type"], "ok");
    let back = wait_frame(&core, core.develop_state().unwrap().unwrap().generation);
    assert!(!back.uncropped);
    assert_eq!((back.output_width, back.output_height), out);

    // 開き直すと（同じ写真でも）元の表示に戻る。
    core.set_develop_view(true).unwrap();
    let st = core.open_develop(v).unwrap();
    let reopened = wait_frame(&core, st.generation);
    assert!(!reopened.uncropped);
    assert_eq!(region_full_size(&core, v), out);
    // 別の写真を開いても。
    core.set_develop_view(true).unwrap();
    let other = by_name(&items, "OTHER.jpg").variant_id;
    let st = core.open_develop(other).unwrap();
    assert!(!wait_frame(&core, st.generation).uncropped);
    core.close().unwrap();
    assert_eq!(hashes(&env.photos), before);
}

/// 描画が実際に使う切り抜き（回転で画像の外に出ないよう制限したもの）。返した切り抜きで描くと、全体の
/// 切り抜きで描いたのと同じ出力になる。
#[test]
fn constrain_crop_returns_the_crop_used_for_rendering() {
    let env = Env::new();
    write_jpeg(&env.photos.join("A.jpg"), (300, 200), 6, None);
    write_jpeg(&env.photos.join("B.jpg"), (300, 200), 7, None);
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let v = by_name(&items, "A.jpg").variant_id;
    let other = by_name(&items, "B.jpg").variant_id;
    assert!(matches!(
        core.constrain_crop(v, &CropRect::FULL, 5.0, None),
        Err(ApiError::NoDevelopSession)
    ));
    core.open_develop(v).unwrap();
    // 回転なしなら、そのまま。
    assert_eq!(
        core.constrain_crop(v, &CropRect::FULL, 0.0, None).unwrap(),
        CropRect::FULL
    );
    // 回転すると、中心と縦横比を保って画像の内側に縮める。
    let c = core.constrain_crop(v, &CropRect::FULL, 8.0, None).unwrap();
    assert!(
        c.left > 0.0 && c.right < 1.0 && c.top > 0.0 && c.bottom < 1.0,
        "{c:?}"
    );
    assert!(((c.left + c.right) * 0.5 - 0.5).abs() < 1e-4);
    assert!(((c.top + c.bottom) * 0.5 - 0.5).abs() < 1e-4);
    // 返した切り抜きは制限し直しても変わらない。
    let again = core.constrain_crop(v, &c, 8.0, None).unwrap();
    for (a, b) in [
        (again.left, c.left),
        (again.top, c.top),
        (again.right, c.right),
        (again.bottom, c.bottom),
    ] {
        assert!((a - b).abs() < 1e-6, "{again:?} / {c:?}");
    }
    let full = render(&core, &rotated_crop(8.0, CropRect::FULL));
    let constrained = render(&core, &rotated_crop(8.0, c));
    assert_eq!(
        (full.output_width, full.output_height),
        (constrained.output_width, constrained.output_height)
    );
    assert_eq!(
        (full.width, full.height),
        (constrained.width, constrained.height)
    );
    // 角度は ±45 度に、切り抜きは各軸 0〜1 に丸めて使う。
    assert_eq!(
        core.constrain_crop(v, &CropRect::FULL, 90.0, None).unwrap(),
        core.constrain_crop(v, &CropRect::FULL, 45.0, None).unwrap()
    );
    // 数でない値・別の写真。
    let nan = CropRect {
        left: f32::NAN,
        ..CropRect::FULL
    };
    assert!(matches!(
        core.constrain_crop(v, &nan, 5.0, None),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(matches!(
        core.constrain_crop(v, &CropRect::FULL, f32::INFINITY, None),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(matches!(
        core.constrain_crop(other, &CropRect::FULL, 5.0, None),
        Err(ApiError::NoDevelopSession)
    ));
    // JSON のコマンド。
    let json: serde_json::Value = serde_json::from_str(&core.execute_json(&format!(
        r#"{{"type":"constrain_crop","variant_id":{},"crop":{{"left":0,"top":0,"right":1,"bottom":1}},"angle_deg":8.0}}"#,
        v.get()
    )))
    .unwrap();
    assert_eq!(json["ok"]["type"], "crop");
    assert!((json["ok"]["crop"]["left"].as_f64().unwrap() - f64::from(c.left)).abs() < 1e-6);
    core.close().unwrap();
}

/// WB のスポイトの合成 DNG（LibRaw が有効なときだけ書く）: 左半分は撮影時の WB で中立の灰色、右半分は
/// 青みのある灰色。撮影時の WB は genzo-testkit の既定（R 2・B 1.5）。
fn make_wb_dng(path: &Path) -> bool {
    if !genzo_raw::LIBRAW_ENABLED {
        eprintln!("LibRaw が無効な build のため、DNG の部分を飛ばす");
        return false;
    }
    use genzo_testkit::bayer::{BayerParams, mosaic, working_to_camera};
    use genzo_testkit::image::FloatImage;
    const CAM_XYZ: [[f32; 3]; 3] = [
        [0.7424, -0.2329, -0.0466],
        [-0.4598, 1.2471, 0.2347],
        [-0.0715, 0.1505, 0.6066],
    ];
    let (w, h) = (128u32, 96u32);
    let scene = FloatImage::from_rgb_fn(w, h, |x, _| {
        if x < w / 2 {
            [0.18, 0.18, 0.18]
        } else {
            [0.14, 0.18, 0.26]
        }
    })
    .unwrap();
    let camera = working_to_camera(&scene, &CAM_XYZ).unwrap();
    let params = BayerParams {
        cam_xyz: Some(CAM_XYZ),
        ..BayerParams::default()
    };
    let raw = mosaic(&camera, &params).unwrap();
    genzo_raw::dng::write_file(path, &raw, &genzo_raw::dng::DngOptions::default()).unwrap();
    true
}

/// WB のスポイト: 灰色の面の上の点を選ぶと、その面を中立にする WB（撮影時の WB と同じ光源なので撮影時の
/// 値）が返る。今の WB によらず、切り抜き・回転があっても同じ被写体の点を指す。適用はしない。
#[test]
fn white_balance_picker_neutralizes_the_picked_point() {
    let env = Env::new();
    write_jpeg(&env.photos.join("J.jpg"), (64, 48), 8, None);
    let has_raw = make_wb_dng(&env.photos.join("R.dng"));
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let jpeg = by_name(&items, "J.jpg").variant_id;
    assert!(matches!(
        core.white_balance_at(jpeg, 0.5, 0.5, None),
        Err(ApiError::NoDevelopSession)
    ));
    // RAW 以外は WB の設定を使わないので、エラー（日本語の説明）。
    core.open_develop(jpeg).unwrap();
    match core.white_balance_at(jpeg, 0.5, 0.5, None) {
        Err(ApiError::InvalidArgument(m)) => assert!(m.contains("RAW"), "{m}"),
        other => panic!("{other:?}"),
    }
    if !has_raw {
        core.close().unwrap();
        return;
    }
    let v = by_name(&items, "R.dng").variant_id;
    let state = core.open_develop(v).unwrap();
    assert!(state.source.is_raw);
    let as_shot = state.source.as_shot_white_balance.expect("撮影時の WB");
    assert!(matches!(
        core.white_balance_at(jpeg, 0.5, 0.5, None),
        Err(ApiError::NoDevelopSession)
    ));
    let near_as_shot = |p: genzo_api::PickedWhiteBalance, what: &str| {
        assert!(
            (p.temperature_k - as_shot.temperature_k).abs() < 20.0
                && (p.tint - as_shot.tint).abs() < 0.5,
            "{what}: {p:?} / 撮影時 {as_shot:?}"
        );
    };
    // 灰色の面（左半分）。
    near_as_shot(
        core.white_balance_at(v, 0.25, 0.5, None).unwrap(),
        "撮影時の WB",
    );
    // 青みのある面（右半分）は、それを中立にする値（光源が青寄りとみなすので色温度が高い）。
    let blue = core.white_balance_at(v, 0.75, 0.5, None).unwrap();
    eprintln!("撮影時の WB {as_shot:?}、青みの面を選んだ WB {blue:?}");
    assert!(
        blue.temperature_k > as_shot.temperature_k + 300.0,
        "{blue:?} / {as_shot:?}"
    );
    // 今の WB を変えても、同じ点なら同じ値（適用はしない: 設定は変わらない）。
    let custom = DevelopSettings {
        white_balance: WhiteBalance::Custom {
            temperature_k: 3200.0,
            tint: 25.0,
        },
        ..Default::default()
    };
    render(&core, &custom);
    near_as_shot(
        core.white_balance_at(v, 0.25, 0.5, None).unwrap(),
        "Custom の WB",
    );
    assert_eq!(
        core.develop_state()
            .unwrap()
            .unwrap()
            .settings
            .white_balance,
        custom.white_balance
    );
    // 切り抜き・回転: 左半分だけを切り抜くと、出力の中心は灰色の面、右半分だけなら青みの面。
    let left = rotated_crop(
        4.0,
        CropRect {
            left: 0.05,
            top: 0.2,
            right: 0.45,
            bottom: 0.8,
        },
    );
    render(&core, &left);
    near_as_shot(
        core.white_balance_at(v, 0.5, 0.5, None).unwrap(),
        "左を切り抜き",
    );
    let right = rotated_crop(
        -4.0,
        CropRect {
            left: 0.55,
            top: 0.2,
            right: 0.95,
            bottom: 0.8,
        },
    );
    render(&core, &right);
    let p = core.white_balance_at(v, 0.5, 0.5, None).unwrap();
    assert!(
        (p.temperature_k - blue.temperature_k).abs() < 20.0,
        "{p:?} / {blue:?}"
    );
    let near_blue = |p: genzo_api::PickedWhiteBalance, what: &str| {
        assert!(
            (p.temperature_k - blue.temperature_k).abs() < 20.0,
            "{what}: {p:?} / {blue:?}"
        );
    };
    // 切り抜いた後の画像（角度補正あり）の四隅・端（0・1 ちょうど）も選べる（画像の内側に収めて求める）。
    for (x, y) in [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0), (0.5, 1.0)] {
        near_blue(
            core.white_balance_at(v, x, y, None).unwrap(),
            &format!("切り抜いた後の端 ({x}, {y})"),
        );
    }
    // 切り抜く前の全体の表示では、全体の画像に対する割合（左の 4 分の 1 は灰色の面）。回転で画像の外に
    // なった角はエラー。
    let g = core.set_develop_view(true).unwrap();
    assert!(wait_frame(&core, g).uncropped);
    near_as_shot(
        core.white_balance_at(v, 0.25, 0.5, None).unwrap(),
        "全体の表示",
    );
    assert!(matches!(
        core.white_balance_at(v, 0.0, 0.0, None),
        Err(ApiError::InvalidArgument(_))
    ));
    // 表示を切り替えた直後: UI がクリックした画像（まだ見せている全体の表示のプレビュー）の表示を送れば、
    // その画像の上の点として求める（切り抜いた表示のプレビューが届く前でも後でも）。
    let g = core.set_develop_view(false).unwrap();
    near_as_shot(
        core.white_balance_at(v, 0.25, 0.5, Some(true)).unwrap(),
        "切り替えの直後に全体の表示の上で選んだ点",
    );
    assert!(!wait_frame(&core, g).uncropped);
    near_as_shot(
        core.white_balance_at(v, 0.25, 0.5, Some(true)).unwrap(),
        "切り抜いた表示が届いた後に、前の全体の表示の上で選んだ点",
    );
    // 省略すると最新のプレビュー（切り抜いた表示。右半分だけ）の上の点（同じ割合でも青みの面）。
    near_blue(
        core.white_balance_at(v, 0.25, 0.5, None).unwrap(),
        "切り抜いた表示",
    );
    near_blue(
        core.white_balance_at(v, 0.25, 0.5, Some(false)).unwrap(),
        "切り抜いた表示（明示）",
    );
    // 範囲の外の点。
    assert!(matches!(
        core.white_balance_at(v, 1.5, 0.5, None),
        Err(ApiError::InvalidArgument(_))
    ));
    // JSON のコマンド（UI の形）。
    let json: serde_json::Value = serde_json::from_str(&core.execute_json(&format!(
        r#"{{"type":"white_balance_at","variant_id":{},"x":0.5,"y":0.5}}"#,
        v.get()
    )))
    .unwrap();
    assert_eq!(json["ok"]["type"], "white_balance", "{json}");
    assert!(json["ok"]["temperature_k"].as_f64().unwrap() > 0.0);
    assert!(json["ok"]["tint"].is_number());
    // クリックした画像の表示を送る形（省略可）。
    let json: serde_json::Value = serde_json::from_str(&core.execute_json(&format!(
        r#"{{"type":"white_balance_at","variant_id":{},"x":0.25,"y":0.5,"uncropped":true}}"#,
        v.get()
    )))
    .unwrap();
    assert_eq!(json["ok"]["type"], "white_balance", "{json}");
    assert!(
        (json["ok"]["temperature_k"].as_f64().unwrap() - f64::from(as_shot.temperature_k)).abs()
            < 20.0,
        "{json} / {as_shot:?}"
    );
    core.close().unwrap();
}

/// 自動補正（DEV-32）: 開いている写真の値を返し、設定は変えない。RAW 以外の写真でも使える。同じ写真・設定なら
/// 同じ値で、露光量などの今の値によらない。JSON のコマンドでも同じ形。値は設定の範囲に収まり、設定に入れて
/// 保存できる。
#[test]
fn auto_tone_returns_values_without_applying_them() {
    let env = Env::new();
    write_jpeg(&env.photos.join("J.jpg"), (96, 64), 8, None);
    let has_raw = make_wb_dng(&env.photos.join("R.dng"));
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let jpeg = by_name(&items, "J.jpg").variant_id;
    assert!(matches!(
        core.auto_tone(jpeg),
        Err(ApiError::NoDevelopSession)
    ));
    let state = core.open_develop(jpeg).unwrap();
    assert!(!state.source.is_raw);
    let a = core.auto_tone(jpeg).unwrap();
    eprintln!("JPEG の自動補正 {a:?}");
    assert!(a.stats.samples > 0);
    assert!(
        a.stats.black_log2 <= a.stats.median_log2 && a.stats.median_log2 <= a.stats.white_log2,
        "{a:?}"
    );
    assert!((-5.0..=5.0).contains(&a.exposure_ev));
    for v in [a.contrast, a.highlights, a.shadows, a.whites, a.blacks] {
        assert!((-100.0..=100.0).contains(&v) && v == v.round(), "{a:?}");
    }
    // 設定は変わっていない。
    assert_eq!(
        core.develop_state().unwrap().unwrap().settings,
        state.settings
    );
    // 今の露光量などによらない。
    let mut moved = state.settings.clone();
    moved.exposure_ev = -1.5;
    moved.tone.shadows = 80.0;
    render(&core, &moved);
    assert_eq!(core.auto_tone(jpeg).unwrap(), a);
    // JSON のコマンド。
    let json: serde_json::Value = serde_json::from_str(
        &core.execute_json(&format!(r#"{{"type":"auto_tone","variant_id":{jpeg}}}"#)),
    )
    .unwrap();
    assert_eq!(json["ok"]["type"], "auto_tone", "{json}");
    assert_eq!(json["ok"]["stats"]["samples"], a.stats.samples);
    assert!((json["ok"]["exposure_ev"].as_f64().unwrap() - f64::from(a.exposure_ev)).abs() < 1e-6);
    // 設定に入れて保存できる（履歴に 1 件）。
    let mut applied = state.settings.clone();
    a.apply(&mut applied);
    assert_eq!(applied.exposure_ev, a.exposure_ev);
    assert_eq!(applied.tone.blacks, a.blacks);
    render(&core, &applied);
    core.flush_develop().unwrap();
    assert_eq!(core.develop_settings(jpeg).unwrap(), applied);
    assert!(core.develop_state().unwrap().unwrap().can_undo);
    // 別の variant ならエラー。
    assert!(matches!(
        core.auto_tone(VariantId::new(jpeg.get() + 1000)),
        Err(ApiError::NoDevelopSession)
    ));
    core.close_develop().unwrap();
    if has_raw {
        let v = by_name(&items, "R.dng").variant_id;
        let state = core.open_develop(v).unwrap();
        assert!(state.source.is_raw);
        let r = core.auto_tone(v).unwrap();
        eprintln!("RAW の自動補正 {r:?}");
        assert!(r.stats.samples > 0);
        // 一様な灰色（0.18）の写真: 中央値は中間より明るく、白飛びもないので、露光量は変えない。黒・中間・白の点が
        // すべて同じ明るさなので、範囲が狭い写真として扱われる（コントラストは上限の +20）。白・黒の点は目標から
        // 遠いので、白レベル・黒レベルは動かさない。
        assert!(
            (r.stats.white_log2 - r.stats.black_log2).abs() < 0.2
                && (r.stats.median_log2 - 0.18f32.log2()).abs() < 0.2,
            "{r:?}"
        );
        assert_eq!(
            (r.exposure_ev, r.highlights, r.shadows, r.whites, r.blacks),
            (0.0, 0.0, 0.0, 0.0, 0.0),
            "{r:?}"
        );
        assert_eq!(r.contrast, 20.0, "{r:?}");
        core.close_develop().unwrap();
    }
    core.close().unwrap();
}

/// 変形（遠近補正。DEV-16）: 切り抜きの制限は変形を考え、自動の遠近補正は格子の写真から傾きを求め、結果を設定に
/// 書くと切り抜く前の全体の表示の寸法（G の外接矩形）が変わる。JSON のコマンドでも同じ。
#[test]
fn transform_constrains_the_crop_and_upright_finds_the_tilt() {
    use genzo_api::{Command, Response, UprightMode};
    use genzo_model::Transform;

    let env = Env::new();
    common::write_grid_jpeg(&env.photos.join("grid.jpg"), (480, 360), 12.0);
    write_jpeg(&env.photos.join("plain.jpg"), (300, 200), 6, None);
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let v = by_name(&items, "grid.jpg").variant_id;
    let plain = by_name(&items, "plain.jpg").variant_id;
    assert!(matches!(
        core.analyze_upright(v, UprightMode::Vertical),
        Err(ApiError::NoDevelopSession)
    ));
    core.open_develop(v).unwrap();
    assert_eq!(core.develop_settings(v).unwrap().process_version, 2);

    // 切り抜きの制限: 変形があると、全体の切り抜きも画像の内側に縮む（回転 0 でも）。
    let strong = Transform {
        vertical: -60.0,
        ..Default::default()
    };
    assert_eq!(
        core.constrain_crop(v, &CropRect::FULL, 0.0, Some(&Transform::default()))
            .unwrap(),
        CropRect::FULL
    );
    let c = core
        .constrain_crop(v, &CropRect::FULL, 0.0, Some(&strong))
        .unwrap();
    assert!(c.width() < 1.0, "{c:?}");
    // 省略すると今の設定の変形（既定: なし）。
    assert_eq!(
        core.constrain_crop(v, &CropRect::FULL, 0.0, None).unwrap(),
        CropRect::FULL
    );
    let nan = Transform {
        vertical: f32::NAN,
        ..Default::default()
    };
    assert!(matches!(
        core.constrain_crop(v, &CropRect::FULL, 0.0, Some(&nan)),
        Err(ApiError::InvalidArgument(_))
    ));

    // 自動の遠近補正: 上がすぼまった格子なので、垂直は負（上辺を広げる）。
    let s = core.analyze_upright(v, UprightMode::Vertical).unwrap();
    assert_eq!(s.mode, UprightMode::Vertical);
    assert!(s.transform.vertical < -5.0, "{s:?}");
    assert_eq!(s.transform.horizontal, 0.0);
    assert!(s.angle_deg.abs() < 1.0, "{s:?}");
    assert!(s.vertical_lines >= 2 && s.residual_deg < 2.0, "{s:?}");
    // 水平（角度だけ）では垂直・水平は今のまま。
    let level = core.analyze_upright(v, UprightMode::Level).unwrap();
    assert!(level.transform.is_identity(), "{level:?}");
    assert!(level.angle_deg.abs() < 1.0);
    // 完全も求められる（水平の線は水平のまま写っているので、水平の値は小さい）。
    let full = core.analyze_upright(v, UprightMode::Full).unwrap();
    assert!(
        full.transform.vertical < -5.0 && full.transform.horizontal.abs() < 10.0,
        "{full:?}"
    );

    // 結果を設定に書くと、切り抜く前の全体（G の外接矩形）の寸法が変わる。
    let before = render(&core, &DevelopSettings::default());
    let mut applied = DevelopSettings::default();
    applied.geometry.angle_deg = s.angle_deg;
    applied.transform = s.transform;
    core.set_develop_view(true).unwrap();
    let after = render(&core, &applied);
    assert!(after.uncropped);
    let gs = after.g_size.expect("G の寸法");
    assert!(gs[0] > 480, "{gs:?}（上辺が広がるので横に広い）");
    assert_eq!(before.g_size, Some([480, 360]));
    // 版 1 の写真では垂直・完全は使えず、水平は使える。
    core.set_develop_view(false).unwrap();
    let v1 = DevelopSettings {
        process_version: 1,
        ..Default::default()
    };
    core.set_settings(&v1, false).unwrap();
    assert!(matches!(
        core.analyze_upright(v, UprightMode::Vertical),
        Err(ApiError::InvalidArgument(_))
    ));
    assert!(core.analyze_upright(v, UprightMode::Level).is_ok());
    // JSON のコマンド。
    let r = core
        .execute(
            serde_json::from_str::<Command>(&format!(
                r#"{{"type":"analyze_upright","variant_id":{v},"mode":"level"}}"#
            ))
            .unwrap(),
        )
        .unwrap();
    assert!(matches!(r, Response::Upright(u) if u.mode == UprightMode::Level));
    core.close_develop().unwrap();

    // 直線のない写真ではエラー。
    core.open_develop(plain).unwrap();
    assert!(matches!(
        core.analyze_upright(plain, UprightMode::Vertical),
        Err(ApiError::InvalidArgument(_))
    ));
    core.close_develop().unwrap();
}
