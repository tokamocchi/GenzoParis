//! XMP サイドカー（FILE-06）: 元のファイルの隣の `.xmp` に、評価・カラーラベル・キーワード・説明のメタデータを
//! 書き出す・読み込む。
//!
//! - **場所**: 元のファイルの拡張子を `xmp` に替えた名前（`DSC0001.ARW` → `DSC0001.xmp`。Adobe の製品の慣習）。
//! - **書き出す内容**: [`crate::xmp_write`] の説明のメタデータとキーワード（`dc:subject`）に、評価
//!   （`xmp:Rating`。0〜5）とカラーラベル（`xmp:Label`。英語の色の名前）を足したもの。現像設定は書かない
//!   （他のソフトの現像設定とは互換がない。互換の保証はしない）。フラグ（採用 / 不採用）は書かない。
//! - **読み込む内容**: 上と同じ項目と、Lightroom の階層キーワード（`lr:hierarchicalSubject`。`親|子` の形）。
//!   評価 −1（Adobe Bridge の「却下」）は不採用として読む。プロパティは要素の形と属性の形のどちらでも読む。
//!   知らないプロパティ（他のソフトの現像設定など）は読み飛ばす。
//! - 名前空間は URI で照合する（接頭辞は何でもよい）。原典（XMP の仕様書・IPTC Photo Metadata Standard）との
//!   照合は人の確認が要る。

use std::path::{Path, PathBuf};

use genzo_model::{ColorLabel, IptcMetadata, MetadataField};
use quick_xml::events::Event;
use quick_xml::name::ResolveResult;
use quick_xml::reader::NsReader;

use crate::xmp_write::{XmpExtra, xmp_packet_with};

/// サイドカーの拡張子。
pub const SIDECAR_EXTENSION: &str = "xmp";

/// 読み込むサイドカーの大きさの上限（バイト。これより大きいものは読まない: 壊れたファイル・別のものと見なす）。
pub const MAX_SIDECAR_BYTES: u64 = 8 * 1024 * 1024;

const NS_RDF: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const NS_XML: &str = "http://www.w3.org/XML/1998/namespace";
const NS_XMP: &str = "http://ns.adobe.com/xap/1.0/";
const NS_DC: &str = "http://purl.org/dc/elements/1.1/";
const NS_PHOTOSHOP: &str = "http://ns.adobe.com/photoshop/1.0/";
const NS_IPTC_CORE: &str = "http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/";
const NS_XMP_RIGHTS: &str = "http://ns.adobe.com/xap/1.0/rights/";
const NS_LIGHTROOM: &str = "http://ns.adobe.com/lightroom/1.0/";

/// 元のファイルのサイドカーの場所（拡張子を `xmp` に替える）。
pub fn sidecar_path(original: &Path) -> PathBuf {
    original.with_extension(SIDECAR_EXTENSION)
}

/// カラーラベルの、サイドカーに書く名前（英語。Lightroom・Bridge の英語版の既定の名前）。
pub fn label_name(label: ColorLabel) -> &'static str {
    match label {
        ColorLabel::Red => "Red",
        ColorLabel::Yellow => "Yellow",
        ColorLabel::Green => "Green",
        ColorLabel::Blue => "Blue",
        ColorLabel::Purple => "Purple",
    }
}

/// サイドカーのラベルの名前からカラーラベル（英語と日本語の色の名前。大文字・小文字は区別しない）。知らない名前
/// （利用者が付けた名前など）は `None`。
pub fn label_from_name(name: &str) -> Option<ColorLabel> {
    match name.trim().to_lowercase().as_str() {
        "red" | "レッド" | "赤" => Some(ColorLabel::Red),
        "yellow" | "イエロー" | "黄" | "黄色" => Some(ColorLabel::Yellow),
        "green" | "グリーン" | "緑" => Some(ColorLabel::Green),
        "blue" | "ブルー" | "青" => Some(ColorLabel::Blue),
        "purple" | "パープル" | "紫" => Some(ColorLabel::Purple),
        _ => None,
    }
}

/// サイドカーの中身（UTF-8 の XML）を作る。書くものが 1 つもなくても、空の記述を持つ有効な XMP を返す。
///
/// `rating` は 0〜5（0 は書かない: 評価なし）。`keywords` は書き出すキーワードの名前。
pub fn sidecar_packet(
    meta: &IptcMetadata,
    keywords: &[String],
    rating: u8,
    label: Option<ColorLabel>,
) -> String {
    let extra = XmpExtra {
        rating: (1..=5).contains(&rating).then_some(rating),
        label: label.map(label_name),
        always: true,
    };
    xmp_packet_with(meta, keywords, &extra).unwrap_or_default()
}

/// サイドカーから読んだ値（書かれていなかった項目は `None`・空）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SidecarData {
    /// 評価（0〜5）。
    pub rating: Option<u8>,
    /// 評価が −1（却下）だった。
    pub rejected: bool,
    /// カラーラベル（知っている色の名前のとき）。
    pub label: Option<ColorLabel>,
    /// 知らないラベルの名前（読み飛ばしたことを知らせる）。
    pub unknown_label: Option<String>,
    /// キーワード（`dc:subject`。名前だけ）。
    pub keywords: Vec<String>,
    /// 階層キーワード（`lr:hierarchicalSubject`。根から順）。
    pub keyword_paths: Vec<Vec<String>>,
    /// 説明のメタデータ（項目と値）。
    pub fields: Vec<(MetadataField, String)>,
}

impl SidecarData {
    /// 読んだ値が 1 つもないか。
    pub fn is_empty(&self) -> bool {
        self.rating.is_none()
            && !self.rejected
            && self.label.is_none()
            && self.keywords.is_empty()
            && self.keyword_paths.is_empty()
            && self.fields.is_empty()
    }
}

/// 単純な値のプロパティ（名前空間・名前）と項目。
const SIMPLE_PROPS: [(&str, &str, MetadataField); 19] = [
    (NS_PHOTOSHOP, "Headline", MetadataField::Headline),
    (
        NS_PHOTOSHOP,
        "AuthorsPosition",
        MetadataField::CreatorJobTitle,
    ),
    (NS_PHOTOSHOP, "City", MetadataField::City),
    (NS_PHOTOSHOP, "State", MetadataField::ProvinceState),
    (NS_PHOTOSHOP, "Country", MetadataField::Country),
    (NS_PHOTOSHOP, "Credit", MetadataField::Credit),
    (NS_PHOTOSHOP, "Source", MetadataField::Source),
    (NS_PHOTOSHOP, "Instructions", MetadataField::Instructions),
    (NS_IPTC_CORE, "Location", MetadataField::Sublocation),
    (NS_IPTC_CORE, "CountryCode", MetadataField::CountryCode),
    (NS_XMP_RIGHTS, "WebStatement", MetadataField::CopyrightUrl),
    (NS_IPTC_CORE, "CiAdrExtadr", MetadataField::CreatorAddress),
    (NS_IPTC_CORE, "CiAdrCity", MetadataField::CreatorCity),
    (NS_IPTC_CORE, "CiAdrRegion", MetadataField::CreatorRegion),
    (NS_IPTC_CORE, "CiAdrPcode", MetadataField::CreatorPostalCode),
    (NS_IPTC_CORE, "CiAdrCtry", MetadataField::CreatorCountry),
    (NS_IPTC_CORE, "CiTelWork", MetadataField::CreatorPhone),
    (NS_IPTC_CORE, "CiEmailWork", MetadataField::CreatorEmail),
    (NS_IPTC_CORE, "CiUrlWork", MetadataField::CreatorUrl),
];

/// 並び（`rdf:Alt`・`rdf:Seq`）の最初の値（`x-default` があればそれ）を読むプロパティと項目。
const LIST_PROPS: [(&str, &str, MetadataField); 5] = [
    (NS_DC, "title", MetadataField::Title),
    (NS_DC, "description", MetadataField::Caption),
    (NS_DC, "creator", MetadataField::Creator),
    (NS_DC, "rights", MetadataField::Copyright),
    (NS_XMP_RIGHTS, "UsageTerms", MetadataField::UsageTerms),
];

/// 読んでいる途中の要素。
struct Open {
    ns: String,
    local: String,
    /// `rdf:li` の `xml:lang` が `x-default` か。
    default_lang: bool,
    text: String,
}

/// 読んだ値の 1 つ（プロパティの名前空間・名前、値、並びの要素か、`x-default` か）。
struct Value {
    ns: String,
    local: String,
    text: String,
    default_lang: bool,
}

fn ns_of(r: &ResolveResult<'_>) -> String {
    match r {
        ResolveResult::Bound(ns) => ns.0.to_owned(),
        _ => String::new(),
    }
}

fn is_container(o: &Open) -> bool {
    o.ns == NS_RDF && matches!(o.local.as_str(), "Alt" | "Seq" | "Bag")
}

/// サイドカー（XMP の XML）を読む。XML として読めなければエラーの文を返す。
pub fn parse_sidecar(xml: &str) -> Result<SidecarData, String> {
    let mut reader = NsReader::from_str(xml);
    let mut stack: Vec<Open> = Vec::new();
    let mut values: Vec<Value> = Vec::new();
    loop {
        let (resolved, event) = reader
            .read_resolved_event()
            .map_err(|e| format!("XML として読めません: {e}"))?;
        let ns = ns_of(&resolved);
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let local = e.local_name().as_ref().to_owned();
                let mut default_lang = false;
                for attr in e.attributes() {
                    let attr = attr.map_err(|e| format!("XML の属性を読めません: {e}"))?;
                    if attr.key.as_namespace_binding().is_some() {
                        continue;
                    }
                    let (a_resolved, a_local) = reader.resolver().resolve_attribute(attr.key);
                    let a_ns = ns_of(&a_resolved);
                    let a_local = a_local.as_ref().to_owned();
                    let value = attr
                        .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                        .map_err(|e| format!("XML の属性の値を読めません: {e}"))?
                        .into_owned();
                    if a_ns == NS_XML && a_local == "lang" {
                        default_lang = value == "x-default";
                    } else if a_ns == NS_RDF && a_local == "resource" {
                        // 値を URI で書く形（`<xmpRights:WebStatement rdf:resource="https://…"/>`）: 属性の値が、
                        // その要素のプロパティの値。
                        let value = value.trim();
                        if ns != NS_RDF && !ns.is_empty() && !value.is_empty() {
                            values.push(Value {
                                ns: ns.clone(),
                                local: local.clone(),
                                text: value.to_owned(),
                                default_lang: false,
                            });
                        }
                    } else if a_ns != NS_RDF && !a_ns.is_empty() {
                        // 属性の形のプロパティ（rdf:Description・構造体の要素に付く）。
                        values.push(Value {
                            ns: a_ns,
                            local: a_local,
                            text: value,
                            default_lang: false,
                        });
                    }
                }
                if matches!(event, Event::Start(_)) {
                    stack.push(Open {
                        ns,
                        local,
                        default_lang,
                        text: String::new(),
                    });
                }
            }
            Event::Text(t) => {
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&t.xml10_content());
                }
            }
            Event::CData(t) => {
                if let Some(top) = stack.last_mut() {
                    top.text.push_str(&t.xml10_content());
                }
            }
            Event::GeneralRef(r) => {
                let ch = match r.resolve_char_ref() {
                    Ok(Some(c)) => Some(c.to_string()),
                    Ok(None) => quick_xml::escape::resolve_xml_entity(&r).map(str::to_owned),
                    Err(e) => return Err(format!("XML の文字参照を読めません: {e}")),
                };
                if let (Some(top), Some(ch)) = (stack.last_mut(), ch) {
                    top.text.push_str(&ch);
                }
            }
            Event::End(_) => {
                let Some(done) = stack.pop() else { continue };
                let text = done.text.trim().to_owned();
                if text.is_empty() {
                    continue;
                }
                if done.ns == NS_RDF && done.local == "li" {
                    // 並びの要素: 並びを持つプロパティ（rdf:li → rdf:Alt など → プロパティ）の値。
                    let n = stack.len();
                    if n >= 2 && is_container(&stack[n - 1]) {
                        let prop = &stack[n - 2];
                        values.push(Value {
                            ns: prop.ns.clone(),
                            local: prop.local.clone(),
                            text,
                            default_lang: done.default_lang,
                        });
                    }
                } else if done.ns != NS_RDF && !done.ns.is_empty() {
                    values.push(Value {
                        ns: done.ns,
                        local: done.local,
                        text,
                        default_lang: false,
                    });
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(collect(values))
}

fn collect(values: Vec<Value>) -> SidecarData {
    let mut out = SidecarData::default();
    // 並びのプロパティは最初の値を使い、x-default があればそれに替える。
    let mut list_default: Vec<bool> = Vec::new();
    for v in values {
        match (v.ns.as_str(), v.local.as_str()) {
            (NS_XMP, "Rating") => {
                // 小数で書くソフトもある（"3.0"）。不採用は −1 だけ（XMP の決まり）。ほかの負の値・5 を超える
                // 値・数でない値は読み飛ばす（不正な値でフラグを変えない）。
                if let Ok(r) = v.text.trim().parse::<f64>() {
                    if r == -1.0 {
                        out.rejected = true;
                        out.rating = None;
                    } else if (0.0..=5.0).contains(&r) {
                        out.rating = Some(r.round() as u8);
                    }
                }
            }
            (NS_XMP, "Label") => match label_from_name(&v.text) {
                Some(l) => out.label = Some(l),
                None => out.unknown_label = Some(v.text),
            },
            (NS_DC, "subject") => {
                if !out.keywords.contains(&v.text) {
                    out.keywords.push(v.text);
                }
            }
            (NS_LIGHTROOM, "hierarchicalSubject") => {
                let path: Vec<String> = v
                    .text
                    .split('|')
                    .map(str::trim)
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned)
                    .collect();
                if !path.is_empty() && !out.keyword_paths.contains(&path) {
                    out.keyword_paths.push(path);
                }
            }
            (NS_XMP_RIGHTS, "Marked") => {
                let status = match v.text.to_lowercase().as_str() {
                    "true" => Some("copyrighted"),
                    "false" => Some("public_domain"),
                    _ => None,
                };
                if let Some(s) = status {
                    set_field(
                        &mut out,
                        &mut list_default,
                        MetadataField::CopyrightStatus,
                        s.to_owned(),
                        true,
                    );
                }
            }
            (ns, local) => {
                if let Some(&(_, _, f)) = SIMPLE_PROPS
                    .iter()
                    .find(|(n, l, _)| *n == ns && *l == local)
                {
                    set_field(&mut out, &mut list_default, f, v.text, true);
                } else if let Some(&(_, _, f)) =
                    LIST_PROPS.iter().find(|(n, l, _)| *n == ns && *l == local)
                {
                    set_field(&mut out, &mut list_default, f, v.text, v.default_lang);
                }
            }
        }
    }
    out
}

/// 項目の値を入れる。すでに値があれば、`preferred`（x-default・単純な値）のときだけ替える（最初の値を保つ）。
fn set_field(
    out: &mut SidecarData,
    preferred_flags: &mut Vec<bool>,
    field: MetadataField,
    text: String,
    preferred: bool,
) {
    if let Some(i) = out.fields.iter().position(|(f, _)| *f == field) {
        if preferred && !preferred_flags[i] {
            out.fields[i].1 = text;
            preferred_flags[i] = true;
        }
    } else {
        out.fields.push((field, text));
        preferred_flags.push(preferred);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn field(d: &SidecarData, f: MetadataField) -> Option<&str> {
        d.fields
            .iter()
            .find(|(x, _)| *x == f)
            .map(|(_, v)| v.as_str())
    }

    #[test]
    fn sidecar_path_replaces_the_extension() {
        assert_eq!(
            sidecar_path(Path::new("a/DSC0001.ARW")),
            Path::new("a/DSC0001.xmp")
        );
        assert_eq!(sidecar_path(Path::new("a/photo")), Path::new("a/photo.xmp"));
    }

    #[test]
    fn written_packet_reads_back() {
        let mut meta = IptcMetadata::default();
        meta.set(MetadataField::Title, Some("夕景 & <海>".to_owned()));
        meta.set(MetadataField::Creator, Some("山田 太郎".to_owned()));
        meta.set(MetadataField::City, Some("京都".to_owned()));
        meta.set(
            MetadataField::CreatorEmail,
            Some("a@example.com".to_owned()),
        );
        meta.set(
            MetadataField::CopyrightStatus,
            Some("copyrighted".to_owned()),
        );
        let keywords = vec!["京都".to_owned(), "紅葉".to_owned()];
        let xml = sidecar_packet(&meta, &keywords, 4, Some(ColorLabel::Green));
        let d = parse_sidecar(&xml).unwrap();
        assert_eq!(d.rating, Some(4));
        assert!(!d.rejected);
        assert_eq!(d.label, Some(ColorLabel::Green));
        assert_eq!(d.keywords, keywords);
        assert_eq!(field(&d, MetadataField::Title), Some("夕景 & <海>"));
        assert_eq!(field(&d, MetadataField::Creator), Some("山田 太郎"));
        assert_eq!(field(&d, MetadataField::City), Some("京都"));
        assert_eq!(
            field(&d, MetadataField::CreatorEmail),
            Some("a@example.com")
        );
        assert_eq!(
            field(&d, MetadataField::CopyrightStatus),
            Some("copyrighted")
        );
    }

    #[test]
    fn empty_values_still_make_a_valid_packet() {
        let xml = sidecar_packet(&IptcMetadata::default(), &[], 0, None);
        assert!(xml.contains("<rdf:Description"));
        let d = parse_sidecar(&xml).unwrap();
        assert!(d.is_empty());
    }

    /// Lightroom の形（属性の形のプロパティ・階層キーワード・ほかのソフトの現像設定）。
    #[test]
    fn reads_attribute_form_and_hierarchical_keywords() {
        let xml = r#"<?xml version="1.0"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="test">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    xmp:Rating="3"
    xmp:Label="Blue"
    photoshop:City="Kyoto &amp; Nara"
    crs:Exposure2012="+0.50">
   <dc:subject><rdf:Bag><rdf:li>旅行</rdf:li><rdf:li>寺</rdf:li></rdf:Bag></dc:subject>
   <lr:hierarchicalSubject><rdf:Bag><rdf:li>場所|京都</rdf:li></rdf:Bag></lr:hierarchicalSubject>
   <dc:title><rdf:Alt><rdf:li xml:lang="en">English</rdf:li><rdf:li xml:lang="x-default">既定の題</rdf:li></rdf:Alt></dc:title>
   <dc:description><rdf:Alt><rdf:li xml:lang="x-default">A &lt;b&gt; &#x3042;</rdf:li></rdf:Alt></dc:description>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#;
        let d = parse_sidecar(xml).unwrap();
        assert_eq!(d.rating, Some(3));
        assert_eq!(d.label, Some(ColorLabel::Blue));
        assert_eq!(d.keywords, vec!["旅行", "寺"]);
        assert_eq!(
            d.keyword_paths,
            vec![vec!["場所".to_owned(), "京都".to_owned()]]
        );
        assert_eq!(field(&d, MetadataField::City), Some("Kyoto & Nara"));
        assert_eq!(field(&d, MetadataField::Title), Some("既定の題"));
        assert_eq!(field(&d, MetadataField::Caption), Some("A <b> あ"));
        assert_eq!(d.fields.len(), 3);
    }

    #[test]
    fn rejected_rating_unknown_label_and_broken_xml() {
        let xml = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/"><xmp:Rating>-1</xmp:Rating><xmp:Label>Review</xmp:Label></rdf:Description>
</rdf:RDF></x:xmpmeta>"#;
        let d = parse_sidecar(xml).unwrap();
        assert!(d.rejected);
        assert_eq!(d.rating, None);
        assert_eq!(d.label, None);
        assert_eq!(d.unknown_label.as_deref(), Some("Review"));
        assert!(parse_sidecar("<a><b></a>").is_err());
        assert_eq!(label_from_name(" レッド "), Some(ColorLabel::Red));
    }

    #[test]
    fn rdf_resource_is_read_as_the_property_value() {
        let xml = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/">
<xmpRights:WebStatement rdf:resource="https://example.com/license"/>
</rdf:Description>
</rdf:RDF></x:xmpmeta>"#;
        let d = parse_sidecar(xml).unwrap();
        assert_eq!(
            field(&d, MetadataField::CopyrightUrl),
            Some("https://example.com/license")
        );
        // 開始と終了のタグで書いた形でも同じ。
        let d =
            parse_sidecar(&xml.replace(r#"license"/>"#, r#"license"></xmpRights:WebStatement>"#))
                .unwrap();
        assert_eq!(
            field(&d, MetadataField::CopyrightUrl),
            Some("https://example.com/license")
        );
        assert_eq!(d.fields.len(), 1);
    }

    #[test]
    fn only_minus_one_means_rejected() {
        let parse = |rating: &str| {
            parse_sidecar(&format!(
                r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="{rating}"/>
</rdf:RDF></x:xmpmeta>"#
            ))
            .unwrap()
        };
        for ok in ["-1", "-1.0"] {
            let d = parse(ok);
            assert!(d.rejected, "{ok}");
            assert_eq!(d.rating, None);
        }
        // ほかの負の値・範囲の外・数でない値は読み飛ばす。
        for bad in ["-2", "-0.5", "-1.5", "6", "NaN", "-inf", "x"] {
            let d = parse(bad);
            assert!(!d.rejected, "{bad}");
            assert_eq!(d.rating, None, "{bad}");
        }
        assert_eq!(parse("3.0").rating, Some(3));
    }
}
