//! 外部エディタ連携（FILE-05）の結合テスト: 16bit TIFF を元のファイルの隣に書いて取り込み、新しい写真を返す。

mod common;

use common::{Env, all_items, by_name, hashes, import, names, write_jpeg};
use genzo_api::{Command, Response};

#[test]
fn external_edit_writes_a_tiff_next_to_the_original_and_imports_it() {
    let env = Env::new();
    write_jpeg(&env.photos.join("A.jpg"), (64, 48), 1, None);
    write_jpeg(&env.photos.join("B.jpg"), (64, 48), 2, None);
    // 取り込んでいないファイルは、外部エディタ用の取り込みで巻き込まない。
    let core = env.open();
    import(&core, &env.photos);
    write_jpeg(&env.photos.join("C.jpg"), (64, 48), 3, None);
    let before = hashes(&env.photos);
    let a = by_name(&all_items(&core), "A.jpg").variant_id;

    let r = core.prepare_external_edit(a).unwrap();
    assert_eq!(r.source_variant_id, a);
    assert_ne!(r.variant_id, a);
    assert_eq!(r.file_name, "A-edit.tif");
    assert_eq!(r.path, env.photos.join("A-edit.tif"));
    assert!(r.path.is_file());
    // 元のファイルは変えない。
    let after = hashes(&env.photos);
    for (p, h) in &before {
        assert_eq!(after.get(p), Some(h), "{}", p.display());
    }
    let items = all_items(&core);
    let mut n = names(&items);
    n.sort();
    assert_eq!(n, ["A-edit.tif", "A.jpg", "B.jpg"]);
    assert_eq!(by_name(&items, "A-edit.tif").variant_id, r.variant_id);

    // もう一度作ると、連番の付いた別のファイルになる（既にあるものは置き換えない）。
    let first = std::fs::read(&r.path).unwrap();
    let c: Command = serde_json::from_value(serde_json::json!({
        "type": "prepare_external_edit", "variant_id": a
    }))
    .unwrap();
    let Response::ExternalEditReady(r2) = core.execute(c).unwrap() else {
        panic!("応答の種類が違う");
    };
    assert_ne!(r2.file_name, r.file_name);
    assert_ne!(r2.variant_id, r.variant_id);
    assert_eq!(std::fs::read(&r.path).unwrap(), first);
    let v = serde_json::to_value(Response::ExternalEditReady(r2)).unwrap();
    assert_eq!(v["type"], "external_edit_ready");
    assert!(v["file_name"].as_str().unwrap().starts_with("A-edit"));
}
