//! XMP サイドカー（FILE-06）の結合テスト: 書き出し（既存のものは飛ばす・置き換えるときは控えを残す）と、
//! 読み込み（評価・カラーラベル・キーワード・説明のメタデータ）、JSON のコマンドの形。

mod common;

use common::{Env, all_items, by_name, import, write_jpeg};
use genzo_api::{Command, Core, Rating, Response, VariantId};
use genzo_model::{ColorLabel, Flag, MetadataField};

fn two(env: &Env) -> (Core, VariantId, VariantId) {
    for (i, n) in ["A.jpg", "B.jpg"].iter().enumerate() {
        write_jpeg(&env.photos.join(n), (64, 48), i as u8, None);
    }
    let core = env.open();
    import(&core, &env.photos);
    let items = all_items(&core);
    let id = |n| by_name(&items, n).variant_id;
    (core, id("A.jpg"), id("B.jpg"))
}

#[test]
fn sidecars_are_written_next_to_the_originals_and_read_back() {
    let env = Env::new();
    let (core, a, b) = two(&env);
    core.set_rating(&[a], Rating::new(4).unwrap()).unwrap();
    core.set_color_label(&[a], Some(ColorLabel::Red)).unwrap();
    core.add_keywords(&[a], &[], &[vec!["場所".to_owned(), "京都".to_owned()]])
        .unwrap();
    core.set_metadata(&[a], &[(MetadataField::Title, Some("夕景".to_owned()))])
        .unwrap();
    let original = std::fs::read(env.photos.join("A.jpg")).unwrap();

    let r = core.write_xmp_sidecars(&[a, b], false).unwrap();
    assert_eq!((r.written, r.replaced, r.skipped_existing), (2, 0, 0));
    assert!(r.failed.is_empty());
    let xmp_a = env.photos.join("A.xmp");
    let text = std::fs::read_to_string(&xmp_a).unwrap();
    assert!(text.contains("<xmp:Rating>4</xmp:Rating>"));
    assert!(text.contains("<xmp:Label>Red</xmp:Label>"));
    assert!(text.contains("京都"));
    // 元のファイルは変えない。
    assert_eq!(std::fs::read(env.photos.join("A.jpg")).unwrap(), original);

    // 既にあれば飛ばす。置き換えるときは、元のものを .xmp.bak に残す。
    std::fs::write(&xmp_a, "other software").unwrap();
    let r = core.write_xmp_sidecars(&[a], false).unwrap();
    assert_eq!((r.written, r.skipped_existing), (0, 1));
    assert_eq!(std::fs::read_to_string(&xmp_a).unwrap(), "other software");
    let r = core.write_xmp_sidecars(&[a], true).unwrap();
    assert_eq!((r.written, r.replaced), (1, 1));
    assert_eq!(
        std::fs::read_to_string(env.photos.join("A.xmp.bak")).unwrap(),
        "other software"
    );

    // A のサイドカーを B の名前にして読み込むと、B に同じ値が入る。
    std::fs::copy(&xmp_a, env.photos.join("B.xmp")).unwrap();
    let r = core.read_xmp_sidecars(&[b]).unwrap();
    assert_eq!((r.applied, r.missing, r.empty), (1, 0, 0));
    assert!(r.failed.is_empty());
    let marks = core.variant_marks(&[b]).unwrap();
    assert_eq!(marks[0].rating, Rating::new(4).unwrap());
    assert_eq!(marks[0].color_label, Some(ColorLabel::Red));
    assert_eq!(marks[0].flag, Flag::None);
    let d = core.variant_details(b).unwrap();
    assert_eq!(d.metadata.get(MetadataField::Title), Some("夕景"));
    let k = core.variant_keywords(&[b]).unwrap();
    assert!(serde_json::to_string(&k).unwrap().contains("京都"));
}

#[test]
fn reading_reports_missing_broken_and_rejected() {
    let env = Env::new();
    let (core, a, b) = two(&env);
    std::fs::write(env.photos.join("A.xmp"), "<a><b></a>").unwrap();
    let r = core.read_xmp_sidecars(&[a, b]).unwrap();
    assert_eq!((r.applied, r.missing), (0, 1));
    assert_eq!(r.failed.len(), 1);
    assert_eq!(r.failed[0].variant_id, a);
    assert_eq!(r.failed[0].name, "A.jpg");

    std::fs::write(
        env.photos.join("B.xmp"),
        r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="-1" xmp:Label="Review"/>
</rdf:RDF></x:xmpmeta>"#,
    )
    .unwrap();
    let r = core.read_xmp_sidecars(&[b]).unwrap();
    assert_eq!((r.applied, r.unknown_labels), (1, 1));
    let marks = core.variant_marks(&[b]).unwrap();
    assert_eq!(marks[0].flag, Flag::Rejected);
    assert_eq!(marks[0].color_label, None);
}

#[test]
fn a_sidecar_with_an_invalid_value_changes_nothing() {
    let env = Env::new();
    let (core, a, _) = two(&env);
    // 評価・ラベルは正しいが、キーワードが長すぎる（カタログの上限を超える）。
    let long = "あ".repeat(1000);
    std::fs::write(
        env.photos.join("A.xmp"),
        format!(
            r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmp:Rating="5" xmp:Label="Red">
<dc:subject><rdf:Bag><rdf:li>京都</rdf:li><rdf:li>{long}</rdf:li></rdf:Bag></dc:subject>
</rdf:Description>
</rdf:RDF></x:xmpmeta>"#
        ),
    )
    .unwrap();
    let r = core.read_xmp_sidecars(&[a]).unwrap();
    assert_eq!(r.applied, 0);
    assert_eq!(r.failed.len(), 1);
    // 評価・ラベル・キーワードのどれも入っていない。
    let marks = core.variant_marks(&[a]).unwrap();
    assert_eq!(marks[0].rating, Rating::new(0).unwrap());
    assert_eq!(marks[0].color_label, None);
    let k = core.variant_keywords(&[a]).unwrap();
    assert!(!serde_json::to_string(&k).unwrap().contains("京都"));
    assert!(core.keyword_tree().unwrap().is_empty());
}

#[test]
fn commands_have_the_documented_shape() {
    let env = Env::new();
    let (core, a, _) = two(&env);
    let c: Command = serde_json::from_value(serde_json::json!({
        "type": "write_xmp_sidecars", "variant_ids": [a]
    }))
    .unwrap();
    let Response::SidecarsWritten(r) = core.execute(c).unwrap() else {
        panic!("応答の種類が違う");
    };
    assert_eq!(r.written, 1);
    let c: Command = serde_json::from_value(serde_json::json!({
        "type": "read_xmp_sidecars", "variant_ids": [a]
    }))
    .unwrap();
    let v = serde_json::to_value(core.execute(c).unwrap()).unwrap();
    assert_eq!(v["type"], "sidecars_read");
    // 書いたものは空（評価もキーワードもない）。
    assert_eq!(v["empty"], 1);
}
