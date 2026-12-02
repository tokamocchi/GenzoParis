//! 現像設定の各項目の型（docs/04_architecture.md の 2.5 節）と値の範囲。
//!
//! どの構造体も `#[serde(default)]` を付け、JSON に欠けている項目は既定値（何もしない値）
//! で補う。値の範囲は [`ranges`] にまとめ、検証（`validate`）と丸め（`normalized`）、
//! UI のスライダーの範囲で共通に使う。

use serde::{Deserialize, Serialize};

/// 値の範囲（両端を含む）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ValueRange {
    /// 最小値。
    pub min: f32,
    /// 最大値。
    pub max: f32,
}

impl ValueRange {
    /// 範囲を作る。
    pub const fn new(min: f32, max: f32) -> Self {
        Self { min, max }
    }

    /// `value` が範囲内（NaN は範囲外）か。
    pub fn contains(self, value: f32) -> bool {
        value >= self.min && value <= self.max
    }

    /// `value` を範囲内に丸める。NaN・無限大は `fallback` に置き換える。
    /// 結果が -0.0 のときは 0.0 にする（ハッシュを安定させるため）。
    pub fn clamp_or(self, value: f32, fallback: f32) -> f32 {
        let v = if value.is_nan() {
            fallback
        } else {
            value.clamp(self.min, self.max)
        };
        if v == 0.0 { 0.0 } else { v }
    }
}

/// 各項目の値の範囲。
pub mod ranges {
    use super::ValueRange;

    /// 露光量（EV）。
    pub const EXPOSURE_EV: ValueRange = ValueRange::new(-5.0, 5.0);
    /// -100〜+100 のスライダー（コントラスト、ハイライト・シャドウ・白・黒、彩度など）。
    pub const SLIDER: ValueRange = ValueRange::new(-100.0, 100.0);
    /// 0〜100 のスライダー（ノイズ軽減、シャープのディテール・マスクなど）。
    pub const AMOUNT_0_100: ValueRange = ValueRange::new(0.0, 100.0);
    /// WB の色温度（K）。
    pub const TEMPERATURE_K: ValueRange = ValueRange::new(2000.0, 50000.0);
    /// WB の色かぶり補正（tint）。
    pub const TINT: ValueRange = ValueRange::new(-150.0, 150.0);
    /// トーンカーブの点の座標（0〜1）。
    pub const CURVE_COORD: ValueRange = ValueRange::new(0.0, 1.0);
    /// 切り抜きの座標（G の外接矩形の幅・高さに対する割合。各軸 0〜1。[`CropRect`](super::CropRect)）。
    pub const CROP_COORD: ValueRange = ValueRange::new(0.0, 1.0);
    /// 角度補正（度）。
    pub const ANGLE_DEG: ValueRange = ValueRange::new(-45.0, 45.0);
    /// レンズ補正の適用量（%。100 でプロファイルどおり）。
    pub const LENS_SCALE: ValueRange = ValueRange::new(0.0, 200.0);
    /// レンズ補正の手動のスライダー（歪曲・周辺減光の量・色収差。-100〜+100）。
    pub const LENS_MANUAL: ValueRange = ValueRange::new(-100.0, 100.0);
    /// 手動の周辺減光の中点（0〜100）。
    pub const LENS_MIDPOINT: ValueRange = ValueRange::new(0.0, 100.0);
    /// 変形の拡大・縮小（%。DEV-16）。
    pub const TRANSFORM_SCALE: ValueRange = ValueRange::new(50.0, 150.0);
    /// シャープの適用量。
    pub const SHARPEN_AMOUNT: ValueRange = ValueRange::new(0.0, 150.0);
    /// シャープの半径。
    pub const SHARPEN_RADIUS: ValueRange = ValueRange::new(0.5, 3.0);
    /// マスクの位置（G 座標。外接矩形の長辺を 1 とする。画像の外側も少し許す）。
    pub const MASK_COORD: ValueRange = ValueRange::new(-1.0, 2.0);
    /// 円形マスクの半径（G 座標。外接矩形の長辺を 1 とする）。
    pub const MASK_RADIUS: ValueRange = ValueRange::new(0.0, 2.0);
    /// 円形マスクの回転（度）。
    pub const MASK_ANGLE_DEG: ValueRange = ValueRange::new(-180.0, 180.0);
    /// ブラシの大きさ（半径。G 座標。外接矩形の長辺を 1 とする。DEV-18）。
    pub const BRUSH_SIZE: ValueRange = ValueRange::new(0.0005, 0.5);
    /// 色域の範囲の見本の色の OKLab の L（露光量の前のシーンリニアの値から求めるので 1 を超えうる。DEV-19）。
    pub const MASK_LAB_L: ValueRange = ValueRange::new(0.0, 10.0);
    /// 色域の範囲の見本の色の OKLab の a・b。
    pub const MASK_LAB_AB: ValueRange = ValueRange::new(-4.0, 4.0);
    /// カラーグレーディングの色相（度。0〜360。0 と 360 は同じ色相）。
    pub const HUE_DEG: ValueRange = ValueRange::new(0.0, 360.0);
    /// スポット修正の位置（O 座標。向きを反映した画像の長辺を 1 とする。画像の外側も少し許す。DEV-21）。
    pub const RETOUCH_COORD: ValueRange = ValueRange::new(-1.0, 2.0);
    /// スポット修正の大きさ（半径。O 座標。DEV-21）。
    pub const RETOUCH_SIZE: ValueRange = ValueRange::new(0.0005, 0.25);
    /// スポット修正のコピー元のずれ（O 座標。DEV-21）。
    pub const RETOUCH_OFFSET: ValueRange = ValueRange::new(-2.0, 2.0);
    /// ポイントカラーの見本の色の彩度（OKLab の C を L で割った値。露光量によらない。DEV-36）。
    pub const POINT_CHROMA: ValueRange = ValueRange::new(0.0, 2.0);
}

/// トーンカーブ 1 本あたりの点の数の上限。
pub const MAX_CURVE_POINTS: usize = 64;
/// 切り抜きの幅・高さの最小値（[`CropRect`] と同じ、各軸の割合）。
pub const MIN_CROP_SIZE: f32 = 0.001;
/// 縦横比の各項の上限。
pub const MAX_ASPECT_TERM: u32 = 65_535;
/// ポイントカラー（DEV-36）の数の上限。
pub const MAX_POINT_COLORS: usize = 8;

/// ホワイトバランス（DEV-03。04 の 2.1 節のステージ 3）。
///
/// JSON では `"as_shot"`、`{"preset": "daylight"}`、
/// `{"custom": {"temperature_k": 5500.0, "tint": 10.0}}` のように表す。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WhiteBalance {
    /// 撮影時の値（カメラが記録した係数）。
    #[default]
    AsShot,
    /// プリセット。
    Preset(WbPreset),
    /// 色温度（K）と色かぶり補正（tint）。カメラ行列を使ってカメラ RGB の係数に変換する。
    Custom {
        /// 色温度（K）。範囲は [`ranges::TEMPERATURE_K`]。
        temperature_k: f32,
        /// 色かぶり補正。正で緑を弱め（マゼンタ寄り）、負で緑を強める。範囲は [`ranges::TINT`]。
        tint: f32,
    },
}

/// ホワイトバランスのプリセット。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WbPreset {
    /// 晴天。
    Daylight,
    /// 曇天。
    Cloudy,
    /// 日陰。
    Shade,
    /// 白熱灯（タングステン）。
    Tungsten,
    /// 蛍光灯。
    Fluorescent,
    /// フラッシュ。
    Flash,
}

impl WbPreset {
    /// すべてのプリセット。
    pub const ALL: [WbPreset; 6] = [
        WbPreset::Daylight,
        WbPreset::Cloudy,
        WbPreset::Shade,
        WbPreset::Tungsten,
        WbPreset::Fluorescent,
        WbPreset::Flash,
    ];

    /// 代表的な色温度（K）と tint を返す。
    ///
    /// 一般的な RAW 現像ソフトのプリセットに近い値を仮に置いている。実際の色は
    /// PoC-4 の評価を経て決める（値を変えると結果が変わるため、変更は process_version の
    /// 更新として扱う）。
    pub const fn temperature_tint(self) -> (f32, f32) {
        match self {
            WbPreset::Daylight => (5500.0, 10.0),
            WbPreset::Cloudy => (6500.0, 10.0),
            WbPreset::Shade => (7500.0, 10.0),
            WbPreset::Tungsten => (2850.0, 0.0),
            WbPreset::Fluorescent => (3800.0, 21.0),
            WbPreset::Flash => (5500.0, 0.0),
        }
    }
}

/// ハイライト・シャドウ・白・黒（DEV-05。04 の 2.1 節のステージ 11）。各 -100〜+100。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ToneParams {
    /// ハイライト。
    pub highlights: f32,
    /// シャドウ。
    pub shadows: f32,
    /// 白レベル。
    pub whites: f32,
    /// 黒レベル。
    pub blacks: f32,
}

/// パラメトリックのトーンカーブ（DEV-07）。各 -100〜+100。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ParametricCurve {
    /// ハイライト。
    pub highlights: f32,
    /// ライト。
    pub lights: f32,
    /// ダーク。
    pub darks: f32,
    /// シャドウ。
    pub shadows: f32,
}

/// トーンカーブの点。座標は 0〜1。
///
/// 横軸・縦軸とも、輝度（または各チャンネル）を IEC 61966-2-1 の伝達関数で符号化した値
/// （04 の 2.6 節のトーンカーブの計算方法）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct CurvePoint {
    /// 入力（横軸）。
    pub x: f32,
    /// 出力（縦軸）。
    pub y: f32,
}

impl CurvePoint {
    /// 点を作る。
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
}

/// トーンカーブ（DEV-07。04 の 2.1 節のステージ 16）。
///
/// 点のカーブは x の昇順に並べ、同じ x の点を含まない。空のカーブは恒等（何もしない）。
/// 点が 1 つだけのカーブは不正とする（2 点以上が必要）。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ToneCurve {
    /// パラメトリックのカーブ。
    pub parametric: ParametricCurve,
    /// 輝度のカーブ（色相を保つため、輝度に対して適用し RGB の比率を保つ）。
    pub luma: Vec<CurvePoint>,
    /// R チャンネルのカーブ。
    pub red: Vec<CurvePoint>,
    /// G チャンネルのカーブ。
    pub green: Vec<CurvePoint>,
    /// B チャンネルのカーブ。
    pub blue: Vec<CurvePoint>,
}

impl ToneCurve {
    /// 何もしないカーブか。
    ///
    /// パラメトリックの値がすべて 0 で、点のカーブがすべて恒等（空、または 0 と 1 を
    /// 端点に持ち、すべての点が y = x の上にある）なら真。
    pub fn is_identity(&self) -> bool {
        self.parametric == ParametricCurve::default()
            && [&self.luma, &self.red, &self.green, &self.blue]
                .into_iter()
                .all(|points| Self::points_are_identity(points))
    }

    /// 点のカーブ 1 本が恒等（何もしない）か。
    ///
    /// 空、または 0 と 1 を端点に持ち、すべての点が y = x の上にあるなら真。点は丸めた設定
    /// （[`DevelopSettings::normalized`](crate::DevelopSettings::normalized) の後。x の昇順）を前提とする。
    /// パイプライン（ステージ 16）が、恒等のカーブを飛ばす判定にこの関数を使う。
    pub fn points_are_identity(points: &[CurvePoint]) -> bool {
        match (points.first(), points.last()) {
            (Some(first), Some(last)) => {
                first.x == 0.0 && last.x == 1.0 && points.iter().all(|p| p.x == p.y)
            }
            _ => true,
        }
    }

    /// 点のカーブ 4 本を、名前とともに返す（検証・丸め用）。
    pub(crate) fn point_curves(&self) -> [(&'static str, &Vec<CurvePoint>); 4] {
        [
            ("luma", &self.luma),
            ("red", &self.red),
            ("green", &self.green),
            ("blue", &self.blue),
        ]
    }

    /// 点のカーブ 4 本への可変参照を返す。
    pub(crate) fn point_curves_mut(&mut self) -> [&mut Vec<CurvePoint>; 4] {
        [
            &mut self.luma,
            &mut self.red,
            &mut self.green,
            &mut self.blue,
        ]
    }
}

/// 色（04 の 2.1 節のステージ 13）: 彩度・自然な彩度（DEV-08。各 -100〜+100）、HSL / カラーミキサー（DEV-09）、
/// カラーグレーディング（DEV-10）、白黒（DEV-25）。
///
/// カラーミキサー・カラーグレーディング・白黒は v1 の機能で、処理バージョン 2 から適用する（版 1 の写真に値があれば
/// 無視して知らせる。genzo-pipeline の `finish::unimplemented_settings`）。式は genzo-pipeline の `finish::color`。
/// 白黒のときは、彩度・自然な彩度・カラーミキサーを使わない（値は保つ。白黒ミキサー [`BlackWhite::mix`] を使う）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ColorParams {
    /// 彩度。
    pub saturation: f32,
    /// 自然な彩度。
    pub vibrance: f32,
    /// HSL / カラーミキサー（色相の帯ごとの色相・彩度・輝度。DEV-09。v1）。
    pub mixer: ColorMixer,
    /// カラーグレーディング（シャドウ・中間調・ハイライト・全体の色付け。DEV-10。v1）。
    pub grading: ColorGrading,
    /// 白黒（DEV-25。v1）。
    pub black_white: BlackWhite,
    /// カメラキャリブレーション（DEV-37。シャドウの色かぶり補正と、赤・緑・青の原色の色相・彩度）。すべて 0 なら
    /// JSON に書かない（この項目を足す前の設定と、現像設定のハッシュが同じになる）。
    #[serde(skip_serializing_if = "Calibration::is_neutral")]
    pub calibration: Calibration,
}

impl ColorParams {
    /// 結果に影響しない設定か（彩度・自然な彩度が 0 で、カラーミキサー・カラーグレーディング・カメラ
    /// キャリブレーションが何もせず、白黒でない）。
    pub fn is_neutral(&self) -> bool {
        self.saturation == 0.0
            && self.vibrance == 0.0
            && self.mixer.is_neutral()
            && self.grading.is_neutral()
            && !self.black_white.enabled
            && self.calibration.is_neutral()
    }
}

/// カメラキャリブレーション（DEV-37。処理バージョン 2 から適用する。Lightroom Classic の「キャリブレーション」の
/// パネルに相当）。各 −100〜+100、既定 0（何もしない）。
///
/// 原色の色相・彩度は、作業色空間（リニア BT.2020）の赤・緑・青の原色を OKLCh の色相で回し・彩度を変えた色に
/// 置き換える 3×3 の行列（白は白のまま）で、その原色を多く含む色ほど大きく動く（カラーミキサーと違い、色相の帯で
/// 区切らない）。シャドウの色かぶり補正は、暗い部分に緑（負）・マゼンタ（正）を足す。式は genzo-pipeline の
/// `finish::color`。白黒のときも当てる（白黒ミキサーの前の色が変わる）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Calibration {
    /// シャドウの色かぶり補正（負で緑、正でマゼンタ）。
    pub shadow_tint: f32,
    /// 赤の原色の色相（正でオレンジ寄り、負でマゼンタ寄り）。
    pub red_hue: f32,
    /// 赤の原色の彩度。
    pub red_saturation: f32,
    /// 緑の原色の色相（正でシアン寄り、負でイエロー寄り）。
    pub green_hue: f32,
    /// 緑の原色の彩度。
    pub green_saturation: f32,
    /// 青の原色の色相（正でパープル寄り、負でシアン寄り）。
    pub blue_hue: f32,
    /// 青の原色の彩度。
    pub blue_saturation: f32,
}

impl Calibration {
    /// 何もしないか（すべて 0）。
    pub fn is_neutral(&self) -> bool {
        *self == Self::default()
    }

    /// 原色の色相・彩度（赤・緑・青の順の `(色相, 彩度)`）。
    pub fn primaries(&self) -> [(f32, f32); 3] {
        [
            (self.red_hue, self.red_saturation),
            (self.green_hue, self.green_saturation),
            (self.blue_hue, self.blue_saturation),
        ]
    }

    /// 原色の色相・彩度のどれかが 0 でないか（行列が要るか）。
    pub fn has_primaries(&self) -> bool {
        self.primaries().iter().any(|(h, s)| *h != 0.0 || *s != 0.0)
    }
}

/// ポイントカラー（DEV-36。処理バージョン 2 から適用する。Lightroom Classic の「ポイントカラー」に相当）の 1 つ:
/// 写真から採った見本の色に近い色だけの、色相・彩度・輝度を動かす。
///
/// 見本の色は、OKLCh の色相と、**彩度を明るさで割った値**（`C / L`。露光量を変えても同じ値になる）で持つ（明るさでは
/// 絞らない）。カラーミキサー（8 つの決まった帯）より狭い範囲を選べる。白黒のときは使わない。式は genzo-pipeline の
/// `finish::color`。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PointColor {
    /// 見本の色の色相（OKLCh の色相。度。0〜360。0 と 360 は同じ色相）。
    pub hue: f32,
    /// 見本の色の彩度（OKLab の C を L で割った値。0〜2。範囲は [`ranges::POINT_CHROMA`]）。
    pub chroma: f32,
    /// 色相の移動（−100〜+100。カラーミキサーの色相と同じ向き・大きさ）。
    pub hue_shift: f32,
    /// 彩度の移動（−100〜+100。−100 で無彩色、+100 で 2 倍）。
    pub saturation_shift: f32,
    /// 輝度の移動（−100〜+100。カラーミキサーの輝度と同じ大きさ）。
    pub luminance_shift: f32,
    /// 色相の範囲（0〜100。既定 50）。大きいほど、見本から色相の離れた色にも効く。
    pub hue_range: f32,
    /// 彩度の範囲（0〜100。既定 50）。大きいほど、見本から彩度の離れた色にも効く。100 で彩度では絞らない。
    pub chroma_range: f32,
}

impl PointColor {
    /// 範囲の既定値（色相・彩度）。
    pub const DEFAULT_RANGE: f32 = 50.0;

    /// 何も動かさないか（色相・彩度・輝度の移動がすべて 0）。
    pub fn is_neutral(&self) -> bool {
        self.hue_shift == 0.0 && self.saturation_shift == 0.0 && self.luminance_shift == 0.0
    }
}

impl Default for PointColor {
    fn default() -> Self {
        Self {
            hue: 0.0,
            chroma: 0.0,
            hue_shift: 0.0,
            saturation_shift: 0.0,
            luminance_shift: 0.0,
            hue_range: Self::DEFAULT_RANGE,
            chroma_range: Self::DEFAULT_RANGE,
        }
    }
}

/// カラーミキサー・白黒ミキサーの色相の帯（DEV-09・DEV-25）。
///
/// 帯の中心は、sRGB の色相環（HSV の色相）の 0°・30°・60°・120°・180°・240°・270°・300° の鮮やかな色の、OKLCh の
/// 色相（genzo-pipeline の `finish::color::HUE_BAND_CENTERS_DEG`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HueBand {
    /// レッド。
    Red,
    /// オレンジ。
    Orange,
    /// イエロー。
    Yellow,
    /// グリーン。
    Green,
    /// アクア。
    Aqua,
    /// ブルー。
    Blue,
    /// パープル。
    Purple,
    /// マゼンタ。
    Magenta,
}

impl HueBand {
    /// すべての帯（色相の順）。
    pub const ALL: [HueBand; 8] = [
        HueBand::Red,
        HueBand::Orange,
        HueBand::Yellow,
        HueBand::Green,
        HueBand::Aqua,
        HueBand::Blue,
        HueBand::Purple,
        HueBand::Magenta,
    ];

    /// JSON の名前（`"red"` など）。
    pub const fn key(self) -> &'static str {
        match self {
            HueBand::Red => "red",
            HueBand::Orange => "orange",
            HueBand::Yellow => "yellow",
            HueBand::Green => "green",
            HueBand::Aqua => "aqua",
            HueBand::Blue => "blue",
            HueBand::Purple => "purple",
            HueBand::Magenta => "magenta",
        }
    }

    /// 名前（`"red"` など）から引く。
    pub fn from_key(key: &str) -> Option<HueBand> {
        HueBand::ALL.into_iter().find(|b| b.key() == key)
    }
}

/// 色相の帯ごとの値（8 個。JSON では帯の名前のオブジェクト `{"red": ..., "orange": ..., ...}`）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct HueBands<T> {
    /// レッド。
    pub red: T,
    /// オレンジ。
    pub orange: T,
    /// イエロー。
    pub yellow: T,
    /// グリーン。
    pub green: T,
    /// アクア。
    pub aqua: T,
    /// ブルー。
    pub blue: T,
    /// パープル。
    pub purple: T,
    /// マゼンタ。
    pub magenta: T,
}

impl<T: Copy> HueBands<T> {
    /// 帯 `band` の値。
    pub fn get(&self, band: HueBand) -> T {
        self.values()[band as usize]
    }

    /// 帯の順（[`HueBand::ALL`]）の値。
    pub fn values(&self) -> [T; 8] {
        [
            self.red,
            self.orange,
            self.yellow,
            self.green,
            self.aqua,
            self.blue,
            self.purple,
            self.magenta,
        ]
    }

    /// 帯の順の値から作る。
    pub fn from_values(v: [T; 8]) -> Self {
        let [red, orange, yellow, green, aqua, blue, purple, magenta] = v;
        Self {
            red,
            orange,
            yellow,
            green,
            aqua,
            blue,
            purple,
            magenta,
        }
    }
}

impl<T> HueBands<T> {
    /// 帯 `band` の値への可変参照。
    pub fn get_mut(&mut self, band: HueBand) -> &mut T {
        match band {
            HueBand::Red => &mut self.red,
            HueBand::Orange => &mut self.orange,
            HueBand::Yellow => &mut self.yellow,
            HueBand::Green => &mut self.green,
            HueBand::Aqua => &mut self.aqua,
            HueBand::Blue => &mut self.blue,
            HueBand::Purple => &mut self.purple,
            HueBand::Magenta => &mut self.magenta,
        }
    }
}

/// カラーミキサーの 1 つの帯の調整（各 -100〜+100）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct HslAdjustment {
    /// 色相（正で色相環の正の向き（例: レッドをオレンジへ）に回す）。
    pub hue: f32,
    /// 彩度（-100 で無彩色、+100 で 2 倍）。
    pub saturation: f32,
    /// 輝度（正で明るく。その色の画素の露光量を変えるのと同じ）。
    pub luminance: f32,
}

impl HslAdjustment {
    /// 何もしないか。
    pub fn is_zero(&self) -> bool {
        *self == Self::default()
    }
}

/// HSL / カラーミキサー（DEV-09。v1）。8 つの色相の帯ごとの色相・彩度・輝度。
pub type ColorMixer = HueBands<HslAdjustment>;

impl ColorMixer {
    /// 何もしないか（すべての帯が 0）。
    pub fn is_neutral(&self) -> bool {
        self.values().iter().all(HslAdjustment::is_zero)
    }
}

/// カラーグレーディングの 1 つの範囲（色相環）の色付け（DEV-10）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct GradingWheel {
    /// 色付けの色相（度。0〜360。sRGB の色相環（HSV の色相）で、0 がレッド・120 がグリーン・240 がブルー）。
    pub hue: f32,
    /// 色付けの強さ（0〜100。0 なら色相は効かない）。
    pub saturation: f32,
    /// 輝度（-100〜+100。正でその範囲を明るく）。
    pub luminance: f32,
}

impl GradingWheel {
    /// 何もしないか（強さと輝度が 0。色相は強さが 0 なら効かない）。
    pub fn is_neutral(&self) -> bool {
        self.saturation == 0.0 && self.luminance == 0.0
    }
}

/// カラーグレーディング（DEV-10。v1）。シャドウ・中間調・ハイライト・全体の色付けと、範囲の重なり（ブレンド）・
/// 境目（バランス）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ColorGrading {
    /// シャドウ。
    pub shadows: GradingWheel,
    /// 中間調。
    pub midtones: GradingWheel,
    /// ハイライト。
    pub highlights: GradingWheel,
    /// 全体（すべての画素に同じように効く）。
    pub global: GradingWheel,
    /// ブレンド（0〜100。既定 50）。大きいほど範囲どうしが広く重なる。
    pub blending: f32,
    /// バランス（-100〜+100。既定 0）。正でハイライトの範囲を広げ（境目を暗い側へ）、負でシャドウの範囲を広げる。
    pub balance: f32,
}

impl ColorGrading {
    /// ブレンドの既定値。
    pub const DEFAULT_BLENDING: f32 = 50.0;

    /// 何もしないか（4 つの範囲がどれも何もしない。ブレンド・バランスは範囲の重みを変えるだけなので見ない）。
    pub fn is_neutral(&self) -> bool {
        self.wheels().iter().all(GradingWheel::is_neutral)
    }

    /// シャドウ・中間調・ハイライト・全体の順の色相環。
    pub fn wheels(&self) -> [GradingWheel; 4] {
        [self.shadows, self.midtones, self.highlights, self.global]
    }
}

impl Default for ColorGrading {
    fn default() -> Self {
        Self {
            shadows: GradingWheel::default(),
            midtones: GradingWheel::default(),
            highlights: GradingWheel::default(),
            global: GradingWheel::default(),
            blending: Self::DEFAULT_BLENDING,
            balance: 0.0,
        }
    }
}

/// 白黒（DEV-25。v1）。既定はカラー（白黒にしない）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct BlackWhite {
    /// 白黒にする（画面の V キー）。
    pub enabled: bool,
    /// 白黒ミキサー（色相の帯ごとの明るさ。各 -100〜+100。正でその色の画素を明るい灰色にする）。すべて 0 なら、
    /// 知覚的な明るさ（OKLab の L）を保った灰色にする。
    pub mix: HueBands<f32>,
}

/// 切り抜きの範囲（DEV-15）。
///
/// 値は G（ジオメトリ補正後の全体。04 の 2.7 節）の外接矩形に対する **各軸の割合** で、
/// 横方向は幅を 1、縦方向は高さを 1 とする（各軸 0〜1）。既定は全体。
/// `left < right`、`top < bottom` で、幅・高さは [`MIN_CROP_SIZE`] 以上。
///
/// **2.7 節の G 座標（外接矩形の長辺を 1 とする座標）とは尺度が異なる。** 保存する値を
/// 各軸の割合にしたのは、画像の寸法（と、角度補正で変わる外接矩形の縦横比）を知らなくても
/// 「全体」を [`CropRect::FULL`] で表せ、範囲の検証ができるようにするため。パイプラインで
/// G 座標が必要なときは [`to_g_coords`](Self::to_g_coords) で変換する（C → G の対応。2.7 節）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CropRect {
    /// 左端。
    pub left: f32,
    /// 上端。
    pub top: f32,
    /// 右端。
    pub right: f32,
    /// 下端。
    pub bottom: f32,
}

impl CropRect {
    /// 全体（切り抜きなし）。
    pub const FULL: CropRect = CropRect {
        left: 0.0,
        top: 0.0,
        right: 1.0,
        bottom: 1.0,
    };

    /// 幅（正規化値）。
    pub fn width(&self) -> f32 {
        self.right - self.left
    }

    /// 高さ（正規化値）。
    pub fn height(&self) -> f32 {
        self.bottom - self.top
    }

    /// 全体（切り抜きなし）か。
    pub fn is_full(&self) -> bool {
        *self == Self::FULL
    }

    /// 2.7 節の G 座標（外接矩形の長辺を 1 とする座標）に変換し、
    /// `[left, top, right, bottom]` を返す。
    ///
    /// `g_width`・`g_height` は G の外接矩形の寸法（単位は問わない。比だけを使う）。
    /// どちらかが正の有限の値でなければ `None`。
    pub fn to_g_coords(&self, g_width: f32, g_height: f32) -> Option<[f32; 4]> {
        let ok = |v: f32| v.is_finite() && v > 0.0;
        if !(ok(g_width) && ok(g_height)) {
            return None;
        }
        let long = g_width.max(g_height);
        let (sx, sy) = (g_width / long, g_height / long);
        Some([
            self.left * sx,
            self.top * sy,
            self.right * sx,
            self.bottom * sy,
        ])
    }
}

impl Default for CropRect {
    fn default() -> Self {
        Self::FULL
    }
}

/// 切り抜きの縦横比の指定（UI で切り抜き枠を操作するときの制約）。
///
/// JSON では `"original"`、`{"ratio": {"w": 3, "h": 2}}` のように表す。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AspectRatio {
    /// 元の画像と同じ縦横比。
    Original,
    /// 指定した縦横比（w : h）。各項は 1〜[`MAX_ASPECT_TERM`]。
    Ratio {
        /// 横。
        w: u32,
        /// 縦。
        h: u32,
    },
}

/// ジオメトリ（切り抜き・角度補正。DEV-15。04 の 2.1 節のステージ 9）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Geometry {
    /// 切り抜きの範囲（G の外接矩形に対する各軸の割合。[`CropRect`]）。
    pub crop: CropRect,
    /// 角度補正（度。-45〜+45）。正の値で、画面上で反時計回り（数学の正の向き）に回転する。
    pub angle_deg: f32,
    /// 縦横比の指定。`None` は自由。
    pub aspect: Option<AspectRatio>,
}

/// 変形（遠近補正。DEV-16。処理バージョン 2 から適用する。Lightroom Classic の「変形」のパネルの手動の項目に
/// 相当）。既定は何もしない（[`Transform::is_identity`]）。
///
/// 遠近補正はステージ 9（ジオメトリ）の座標の変換に、回転（[`Geometry::angle_deg`]）と一緒に入り、リサンプリングは
/// 1 回のまま（04 の 2.1 節・2.7 節）。式は genzo-pipeline の `perspective`: 歪曲補正の後の画像（D）を、中心を原点・
/// 対角線の半分を 1 とした座標で、垂直・水平の値に比例した角度でカメラを傾け直す射影変換（回転の行列を
/// `K · R · K⁻¹` の形で当てる）にかけ、縦横比を変える。拡大・縮小とずらしは、その結果から G の外接矩形（出力の枠）を
/// 決めた後に、枠の中心のまわり・画面の軸の向きに当てる（枠は変えず、枠の中の画像を動かす）。
///
/// 自動の補正（Upright 相当。水平・垂直・完全）は、画像の直線を検出してこの項目と角度補正の値を求めて設定に
/// 書き込む操作（genzo-api の `Core::analyze_upright`）で、描画は値だけを見る（処理バージョンを上げなくても
/// 結果が再現できる）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Transform {
    /// 垂直方向の遠近補正（-100〜+100）。負で画像の上辺を広げ（見上げて撮った建物の、上へすぼまる垂直線を
    /// 平行にする）、正で下辺を広げる。±100 で約 ±40 度の傾き（genzo-pipeline の `perspective::TILT_MAX_DEG`）。
    pub vertical: f32,
    /// 水平方向の遠近補正（-100〜+100）。正で右辺を広げ（右へ遠ざかる面の、右へすぼまる水平線を平行にする）、
    /// 負で左辺を広げる。
    pub horizontal: f32,
    /// 縦横比の変更（-100〜+100）。負で横に伸ばし、正で縦に伸ばす（±100 で縦横比が 1.5 倍）。
    pub aspect: f32,
    /// 拡大・縮小（%。50〜150。既定 100）。中心を変えずに拡大・縮小する。
    pub scale: f32,
    /// 横方向のずらし（-100〜+100。画像の幅の半分に対する割合。正で画像を右へ動かす）。
    pub offset_x: f32,
    /// 縦方向のずらし（-100〜+100。画像の高さの半分に対する割合。正で画像を下へ動かす）。
    pub offset_y: f32,
}

impl Transform {
    /// 拡大・縮小の既定値（%）。
    pub const DEFAULT_SCALE: f32 = 100.0;

    /// 何も変形しない設定か（すべての項目が既定値）。
    pub fn is_identity(&self) -> bool {
        *self == Self::default()
    }
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            vertical: 0.0,
            horizontal: 0.0,
            aspect: 0.0,
            scale: Self::DEFAULT_SCALE,
            offset_x: 0.0,
            offset_y: 0.0,
        }
    }
}

/// レンズ補正（DEV-14。v1。処理バージョン 2 から適用する）。既定は無効。
///
/// - **プロファイルによる補正**: RAW に埋め込まれた補正の情報（Sony の ARW のタグ・DNG の opcode。
///   genzo-raw の `lens`）を使う。どの情報を使ったかは [`RenderDeps::lens_profile`] に記録する。
///   lensfun などの外部のデータは使わない（利用者の決定）。
/// - **手動の補正**: 補正の情報がない写真（と、プロファイルの補正に重ねる微調整）のためのスライダー。
///
/// 周辺減光と倍率色収差はステージ 7（段階 A1。カメラ RGB）、歪曲補正はステージ 9（ジオメトリ。段階 C で、
/// ガイドの段階 B にも影響する）で適用する（04 の 2.1 節・2.7 節）。式は genzo-pipeline の `lens`。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct LensCorrection {
    /// プロファイルによる補正（歪曲・周辺減光）を有効にする。
    pub profile_enabled: bool,
    /// 歪曲補正の適用量（%。0〜200、100 でプロファイルどおり）。
    pub distortion_scale: f32,
    /// 周辺減光補正の適用量（%。0〜200、100 でプロファイルどおり）。
    pub vignetting_scale: f32,
    /// 倍率色収差を除去する（プロファイルの色収差の情報を使う）。
    pub remove_chromatic_aberration: bool,
    /// 手動の歪曲補正（-100〜+100）。正で樽型の歪曲（線が外へふくらむ）を、負で糸巻き型の歪曲を補正する。
    pub distortion: f32,
    /// 手動の周辺減光の補正量（-100〜+100）。正で四隅を明るくし、負で暗くする。
    pub vignetting_amount: f32,
    /// 手動の周辺減光の中点（0〜100。既定 50）。小さいほど中心に近い位置から補正する。
    pub vignetting_midpoint: f32,
    /// 手動の倍率色収差の補正の赤 / シアン（-100〜+100）。正で赤のチャンネルの像を大きくする。
    pub ca_red_cyan: f32,
    /// 手動の倍率色収差の補正の青 / 黄（-100〜+100）。正で青のチャンネルの像を大きくする。
    pub ca_blue_yellow: f32,
    /// フリンジ軽減（DEV-35。明暗の差の大きい輪郭の紫・緑の縁取りの彩度を下げる）。既定値のままなら JSON に
    /// 書かない（この項目を足す前の設定と、現像設定のハッシュが同じになる）。
    #[serde(skip_serializing_if = "Defringe::is_default")]
    pub defringe: Defringe,
}

/// フリンジ軽減（DEV-35。処理バージョン 2 から適用する。Lightroom Classic の「フリンジ軽減」に相当）。既定は量 0
/// （何もしない）。
///
/// 倍率色収差の補正（チャンネルごとの像の大きさのずれを直す。ステージ 7）では消えない、明るい部分のまわりの紫・緑の
/// 縁取り（軸上色収差・センサーのにじみ）を、**明暗の差の大きい輪郭の近く**の、**指定した色相の範囲**の画素の彩度を
/// 下げて目立たなくする。段階 C のステージ 13（色）の最初に当てる（周辺の画素の明るさを使う）。式は genzo-pipeline の
/// `finish::color`。色相は sRGB の色相環（HSV の色相。度。カラーグレーディングの色相環と同じ）で表す。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Defringe {
    /// 紫の縁取りの軽減の量（0〜100）。
    pub purple_amount: f32,
    /// 紫とみなす色相の範囲の始まり（度。0〜360。既定 250）。
    pub purple_hue_min: f32,
    /// 紫とみなす色相の範囲の終わり（度。0〜360。既定 320）。始まり以上。
    pub purple_hue_max: f32,
    /// 緑の縁取りの軽減の量（0〜100）。
    pub green_amount: f32,
    /// 緑とみなす色相の範囲の始まり（度。0〜360。既定 90）。
    pub green_hue_min: f32,
    /// 緑とみなす色相の範囲の終わり（度。0〜360。既定 170）。始まり以上。
    pub green_hue_max: f32,
}

impl Defringe {
    /// 紫の色相の範囲の既定値（度）。
    pub const DEFAULT_PURPLE_HUE: (f32, f32) = (250.0, 320.0);
    /// 緑の色相の範囲の既定値（度）。
    pub const DEFAULT_GREEN_HUE: (f32, f32) = (90.0, 170.0);

    /// 何もしない（量がどちらも 0）か。
    pub fn is_neutral(&self) -> bool {
        self.purple_amount == 0.0 && self.green_amount == 0.0
    }

    /// 既定値のままか（JSON に書くかどうかの判定）。
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

impl Default for Defringe {
    fn default() -> Self {
        Self {
            purple_amount: 0.0,
            purple_hue_min: Self::DEFAULT_PURPLE_HUE.0,
            purple_hue_max: Self::DEFAULT_PURPLE_HUE.1,
            green_amount: 0.0,
            green_hue_min: Self::DEFAULT_GREEN_HUE.0,
            green_hue_max: Self::DEFAULT_GREEN_HUE.1,
        }
    }
}

impl LensCorrection {
    /// 手動の周辺減光の中点の既定値。
    pub const DEFAULT_VIGNETTING_MIDPOINT: f32 = 50.0;

    /// 補正を何もしない設定か（結果が補正なしと同じかどうかは、写真の補正の情報にもよる）。
    pub fn is_disabled(&self) -> bool {
        !self.profile_enabled
            && !self.remove_chromatic_aberration
            && !self.has_manual()
            && self.defringe.is_neutral()
    }

    /// 手動の補正のどれかが 0 でないか（中点は量が 0 なら効かないので見ない）。
    pub fn has_manual(&self) -> bool {
        self.distortion != 0.0
            || self.vignetting_amount != 0.0
            || self.ca_red_cyan != 0.0
            || self.ca_blue_yellow != 0.0
    }
}

impl Default for LensCorrection {
    fn default() -> Self {
        Self {
            profile_enabled: false,
            distortion_scale: 100.0,
            vignetting_scale: 100.0,
            remove_chromatic_aberration: false,
            distortion: 0.0,
            vignetting_amount: 0.0,
            vignetting_midpoint: Self::DEFAULT_VIGNETTING_MIDPOINT,
            ca_red_cyan: 0.0,
            ca_blue_yellow: 0.0,
            defringe: Defringe::default(),
        }
    }
}

/// シャープ（DEV-12。v1。04 の 2.1 節のステージ 14。処理バージョン 2 から適用する）。既定は適用量 0（何もしない）。
///
/// 式は genzo-pipeline の `finish::sharpen`（アンシャープマスク。輝度だけにかける）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Sharpening {
    /// 適用量（0〜150）。
    pub amount: f32,
    /// 半径（0.5〜3.0）。**写真のフル解像度の画素**（G の画素。既定の切り抜きの範囲の画素）で表し、パイプラインは
    /// G の長辺に対する割合に直して、プレビューでは縮小率で換算する（04 の 1.1 節の 5.・2.7 節。決定事項ログ No.138）。
    pub radius: f32,
    /// ディテール（0〜100。既定 25）。小さいほど細かい模様（小さな明暗の差）を強めず、輪郭のにじみ（ハロー）を抑える。
    pub detail: f32,
    /// マスク（0〜100。既定 0）。大きいほど、輪郭のない平らな部分（空・肌）にかけない。
    pub masking: f32,
}

impl Sharpening {
    /// 半径の既定値（画素）。
    pub const DEFAULT_RADIUS: f32 = 1.0;
    /// ディテールの既定値。
    pub const DEFAULT_DETAIL: f32 = 25.0;

    /// 何もしない（適用量が 0）か。
    pub fn is_disabled(&self) -> bool {
        self.amount == 0.0
    }
}

impl Default for Sharpening {
    fn default() -> Self {
        Self {
            amount: 0.0,
            radius: Self::DEFAULT_RADIUS,
            detail: Self::DEFAULT_DETAIL,
            masking: 0.0,
        }
    }
}

/// テクスチャ・明瞭度・かすみの除去（DEV-11。v1。04 の 2.1 節のステージ 12。処理バージョン 2 から適用する）。
/// 各 −100〜+100、既定 0（何もしない）。
///
/// 正の値で強め、負の値で弱める（テクスチャ・明瞭度の負は細部をなめらかにし、かすみの除去の負はかすみを足す）。
/// 式は genzo-pipeline の `finish::presence`（明瞭度とかすみの除去は段階 B のガイドの値を使う）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PresenceParams {
    /// テクスチャ（中くらいの細部の明暗）。
    pub texture: f32,
    /// 明瞭度（大きめの範囲の明暗の差）。
    pub clarity: f32,
    /// かすみの除去。
    pub dehaze: f32,
}

impl PresenceParams {
    /// 3 つとも 0（何もしない）か。
    pub fn is_neutral(&self) -> bool {
        self.texture == 0.0 && self.clarity == 0.0 && self.dehaze == 0.0
    }
}

/// 切り抜き後の周辺光量補正（効果。DEV-24。v1。04 の 2.1 節のステージ 16。処理バージョン 2 から適用する）。
///
/// 切り抜いた後の画像の四隅を暗く（量が負）・明るく（量が正）する作品づくりの効果（レンズの周辺減光の補正
/// （`lens.vignetting_amount`）とは別）。既定は量 0（何もしない）。式は genzo-pipeline の `finish::effects`。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PostCropVignette {
    /// 量（−100〜+100）。負で暗く、正で明るくする。
    pub amount: f32,
    /// 中点（0〜100。既定 50）。小さいほど中心の近くから効く。
    pub midpoint: f32,
    /// 丸み（−100〜+100。既定 0）。0 で画像の縦横比に合わせた楕円、+100 で円、負で角の丸い四角に近づく。
    pub roundness: f32,
    /// ぼかし（0〜100。既定 50）。境目の幅。
    pub feather: f32,
    /// ハイライトの保護（0〜100。既定 0）。暗くするとき、明るい部分の効きを弱める。
    pub highlights: f32,
    /// 手動の中心（既定 `None`）。`None` なら切り抜きの中心（切り抜きを動かすと一緒に動く）。値があれば、
    /// 切り抜きによらずこの位置を中心にする（楕円の大きさと形は切り抜きから決めたまま）。`None` のときは JSON に
    /// 書かない（この項目を足す前の設定と、現像設定のハッシュが同じになる）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub center: Option<VignetteCenter>,
}

/// 切り抜き後の周辺光量補正の手動の中心（[`PostCropVignette::center`]）。座標は切り抜き（[`CropRect`]）と同じ、
/// G の外接矩形の幅・高さに対する割合（各軸 0〜1。左上が (0, 0)）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct VignetteCenter {
    /// 横の位置。
    pub x: f32,
    /// 縦の位置。
    pub y: f32,
}

impl PostCropVignette {
    /// 中点の既定値。
    pub const DEFAULT_MIDPOINT: f32 = 50.0;
    /// ぼかしの既定値。
    pub const DEFAULT_FEATHER: f32 = 50.0;

    /// 何もしない（量が 0）か。
    pub fn is_neutral(&self) -> bool {
        self.amount == 0.0
    }
}

impl Default for PostCropVignette {
    fn default() -> Self {
        Self {
            amount: 0.0,
            midpoint: Self::DEFAULT_MIDPOINT,
            roundness: 0.0,
            feather: Self::DEFAULT_FEATHER,
            highlights: 0.0,
            center: None,
        }
    }
}

/// 粒子（効果。DEV-24。v1。04 の 2.1 節のステージ 16。処理バージョン 2 から適用する）。既定は量 0（何もしない）。
///
/// 模様は写真と画像の上の位置（G の座標）だけで決まり、プレビューと書き出しで同じになる（縮小のプレビューは、
/// フル解像度の模様を画素の範囲で平均したもの）。式は genzo-pipeline の `finish::effects`。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Grain {
    /// 量（0〜100）。
    pub amount: f32,
    /// 大きさ（0〜100。既定 25）。
    pub size: f32,
    /// 粗さ（0〜100。既定 50）。大きいほど、粒の大きさが不ぞろいになる（大きな粒が混ざる）。
    pub roughness: f32,
}

impl Grain {
    /// 大きさの既定値。
    pub const DEFAULT_SIZE: f32 = 25.0;
    /// 粗さの既定値。
    pub const DEFAULT_ROUGHNESS: f32 = 50.0;

    /// 何もしない（量が 0）か。
    pub fn is_neutral(&self) -> bool {
        self.amount == 0.0
    }
}

impl Default for Grain {
    fn default() -> Self {
        Self {
            amount: 0.0,
            size: Self::DEFAULT_SIZE,
            roughness: Self::DEFAULT_ROUGHNESS,
        }
    }
}

/// 効果（切り抜き後の周辺光量補正・粒子。DEV-24。v1）。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct EffectsParams {
    /// 切り抜き後の周辺光量補正。
    pub vignette: PostCropVignette,
    /// 粒子。
    pub grain: Grain,
}

impl EffectsParams {
    /// 何もしない設定か。
    pub fn is_neutral(&self) -> bool {
        self.vignette.is_neutral() && self.grain.is_neutral()
    }
}

/// カメラプロファイル・ルックの ID の文字数の上限（[`is_valid_profile_id`]）。
pub const MAX_PROFILE_ID_CHARS: usize = 200;

/// カメラプロファイル・ルックの ID として使える文字列か（1〜[`MAX_PROFILE_ID_CHARS`] 文字、制御文字を含まない、
/// 前後に空白がない）。
pub fn is_valid_profile_id(id: &str) -> bool {
    let n = id.chars().count();
    (1..=MAX_PROFILE_ID_CHARS).contains(&n) && !id.chars().any(char::is_control) && id.trim() == id
}

/// カメラプロファイル・ルック（DEV-17。v1。04 の 2.1 節のステージ 8 と、段階 C のルックテーブル・ルック。処理
/// バージョン 2 から適用する）。
///
/// プロファイル（DCP）とルック（3D LUT。.cube）は、利用者が取り込んだもの（genzo-api の `profiles`。カタログの
/// データのフォルダの `profiles`）を ID で指す。使ったファイルの内容は [`RenderDeps::profile`]・
/// [`RenderDeps::look`] に記録し、変わったら警告する（レビュー R-08）。既定は標準（RAW のカメラ行列。今までどおり）
/// でルックなし（何もしない）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ProfileSettings {
    /// カメラプロファイル（DCP）の ID。`None` は標準（RAW のカメラ行列）。RAW 以外の写真には使わない。
    pub camera: Option<String>,
    /// ルック（3D LUT。.cube）の ID。`None` はなし。
    pub look: Option<String>,
    /// ルックの適用量（%。0〜100。既定 100）。
    pub look_amount: f32,
}

impl Default for ProfileSettings {
    fn default() -> Self {
        Self {
            camera: None,
            look: None,
            look_amount: Self::DEFAULT_LOOK_AMOUNT,
        }
    }
}

impl ProfileSettings {
    /// ルックの適用量の既定値。
    pub const DEFAULT_LOOK_AMOUNT: f32 = 100.0;

    /// ルックが効くか（ルックがあり、適用量が 0 でない）。
    pub fn look_is_active(&self) -> bool {
        self.look.is_some() && self.look_amount > 0.0
    }

    /// 何もしない（標準のプロファイルで、ルックが効かない）か。
    pub fn is_neutral(&self) -> bool {
        self.camera.is_none() && !self.look_is_active()
    }
}

/// ハイライト復元の方式（DEV-06。v1。04 の 2.1 節のステージ 4。処理バージョン 2 から適用する）。
///
/// JSON では `"clip"`・`"neutral"`・`"reconstruct"`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HighlightMethod {
    /// 白で切りそろえる（復元しない）。飽和した画素の近傍を、すべてのチャンネルが飽和する値で切りそろえる
    /// （処理バージョン 1 と同じ。genzo-pipeline の `sensor::wb` の飽和の切りそろえ）。
    #[default]
    Clip,
    /// 明るさだけを復元する（無彩色）。飽和したチャンネルを、飽和していないチャンネルの値と飽和の値の大きい方に
    /// する（色は推定しない）。
    Neutral,
    /// 色を保って復元する。飽和したチャンネルを、近傍の飽和していない画素の色の比から再構成する。
    Reconstruct,
}

impl HighlightMethod {
    /// すべての方式。
    pub const ALL: [HighlightMethod; 3] = [
        HighlightMethod::Clip,
        HighlightMethod::Neutral,
        HighlightMethod::Reconstruct,
    ];
}

/// ハイライト復元（DEV-06。v1。04 の 2.1 節のステージ 4。処理バージョン 2 から適用する）。
///
/// 既定は「白で切りそろえる」（復元しない。処理バージョン 1 と同じ結果。決定事項ログ No.126）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct HighlightRecovery {
    /// 方式。
    pub method: HighlightMethod,
    /// 量（0〜100。既定 100）。0 で切りそろえ（[`HighlightMethod::Clip`]）と同じ結果、100 で方式どおりに
    /// 復元する。[`HighlightMethod::Clip`] では使わない。
    pub amount: f32,
}

impl HighlightRecovery {
    /// 量の既定値。
    pub const DEFAULT_AMOUNT: f32 = 100.0;

    /// 復元しない（切りそろえと同じ結果になる）設定か。
    pub fn is_disabled(&self) -> bool {
        self.method == HighlightMethod::Clip || self.amount == 0.0
    }
}

impl Default for HighlightRecovery {
    fn default() -> Self {
        Self {
            method: HighlightMethod::Clip,
            amount: Self::DEFAULT_AMOUNT,
        }
    }
}

/// ノイズ軽減（DEV-13。v1。04 の 2.1 節のステージ 6。処理バージョン 2 から適用する）。既定は量が 0（何もしない）。
///
/// 「ディテール」「コントラスト」は量が 0 なら効かない。式は genzo-pipeline の `sensor::denoise`。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct NoiseReduction {
    /// 輝度ノイズの軽減（0〜100）。
    pub luminance: f32,
    /// 輝度ノイズの軽減のディテール（0〜100。既定 50）。大きいほど細かい模様を残す（細かい段の軽減を弱める）。
    pub luminance_detail: f32,
    /// 輝度ノイズの軽減のコントラスト（0〜100。既定 0）。大きいほど大きな模様の明暗を残す（粗い段の軽減を弱める）。
    pub luminance_contrast: f32,
    /// 色ノイズの軽減（0〜100）。
    pub color: f32,
    /// 色ノイズの軽減のディテール（0〜100。既定 50）。大きいほど細かい色の境界を残す（細かい段の軽減を弱める）。
    pub color_detail: f32,
}

impl NoiseReduction {
    /// ディテールの既定値（輝度・色）。
    pub const DEFAULT_DETAIL: f32 = 50.0;

    /// 量がどちらも 0（何もしない）か。
    pub fn is_disabled(&self) -> bool {
        self.luminance == 0.0 && self.color == 0.0
    }
}

impl Default for NoiseReduction {
    fn default() -> Self {
        Self {
            luminance: 0.0,
            luminance_detail: Self::DEFAULT_DETAIL,
            luminance_contrast: 0.0,
            color: 0.0,
            color_detail: Self::DEFAULT_DETAIL,
        }
    }
}

/// ディテール（シャープ・ノイズ軽減。v1）。
///
/// ノイズ軽減は段階 A1、シャープは段階 C に属するため、段階ごとのハッシュでは別々に扱う。
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct DetailParams {
    /// シャープ。
    pub sharpening: Sharpening,
    /// ノイズ軽減。
    pub noise_reduction: NoiseReduction,
}

impl DetailParams {
    /// 何もしない設定か。
    pub fn is_neutral(&self) -> bool {
        self.sharpening.is_disabled() && self.noise_reduction.is_disabled()
    }
}

/// 結果に影響する外部データの参照（04 の 2.5 節。レビュー R-08）。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct DataRef {
    /// データの ID（例: カメラ行列のデータファイルの名前）。
    pub id: String,
    /// データの内容の SHA-256（小文字の 16 進数 64 文字）。未定のときは空文字列。
    pub sha256: String,
}

impl DataRef {
    /// 参照を作る。
    pub fn new(id: impl Into<String>, sha256: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            sha256: sha256.into(),
        }
    }
}

/// 現像結果に影響する外部データ。値が変わったら、同じ設定でも結果が変わりうる（04 の 2.5 節）。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct RenderDeps {
    /// カメラ行列・プロファイル。RAW 以外の入力では空のままでよい。
    pub camera_profile: DataRef,
    /// レンズ補正のデータ（埋め込みの補正の情報。ID は出どころと機種・レンズ、SHA-256 は情報の内容。
    /// genzo-api の `deps`）。補正の情報のない写真・RAW 以外は `None`。
    pub lens_profile: Option<DataRef>,
    /// RAW デコーダとその設定（例: `"libraw-0.21.2"`）。
    pub raw_decoder: String,
    /// カメラプロファイル（DCP。DEV-17）。ID は `dcp:<プロファイルの ID>`、SHA-256 はファイルの内容。標準（RAW の
    /// カメラ行列。そのときの行列は [`camera_profile`](Self::camera_profile)）・RAW 以外・見つからないときは `None`。
    /// ステージ 3 の色温度 ⇔ WB の係数の変換は、プロファイルを使っても `camera_profile` の行列のまま。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<DataRef>,
    /// ルック（3D LUT。DEV-17）。ID は `cube:<ルックの ID>`、SHA-256 はファイルの内容。使わない・見つからないときは
    /// `None`。段階 C だけに影響する（[`RenderDeps::hash_for_phase`]）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub look: Option<DataRef>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn value_range_clamps_and_replaces_nan() {
        let r = ValueRange::new(-1.0, 1.0);
        assert!(r.contains(1.0) && r.contains(-1.0) && !r.contains(1.5));
        assert!(!r.contains(f32::NAN));
        assert_eq!(r.clamp_or(2.0, 0.0), 1.0);
        assert_eq!(r.clamp_or(f32::NEG_INFINITY, 0.0), -1.0);
        assert_eq!(r.clamp_or(f32::NAN, 0.25), 0.25);
        let z = r.clamp_or(-0.0, 0.0);
        assert!(z == 0.0 && z.is_sign_positive());
    }

    #[test]
    fn wb_presets_have_temperatures_in_range() {
        for p in WbPreset::ALL {
            let (t, tint) = p.temperature_tint();
            assert!(ranges::TEMPERATURE_K.contains(t), "{p:?}");
            assert!(ranges::TINT.contains(tint), "{p:?}");
        }
        assert!(WbPreset::Tungsten.temperature_tint().0 < WbPreset::Daylight.temperature_tint().0);
        assert!(WbPreset::Shade.temperature_tint().0 > WbPreset::Cloudy.temperature_tint().0);
    }

    #[test]
    fn white_balance_json_forms() {
        assert_eq!(
            serde_json::to_string(&WhiteBalance::AsShot).unwrap(),
            "\"as_shot\""
        );
        assert_eq!(
            serde_json::to_string(&WhiteBalance::Preset(WbPreset::Daylight)).unwrap(),
            r#"{"preset":"daylight"}"#
        );
        assert_eq!(
            serde_json::to_string(&WhiteBalance::Custom {
                temperature_k: 5000.0,
                tint: -3.5
            })
            .unwrap(),
            r#"{"custom":{"temperature_k":5000.0,"tint":-3.5}}"#
        );
        let wb: WhiteBalance = serde_json::from_str(r#"{"preset":"tungsten"}"#).unwrap();
        assert_eq!(wb, WhiteBalance::Preset(WbPreset::Tungsten));
    }

    #[test]
    fn tone_curve_identity() {
        let mut c = ToneCurve::default();
        assert!(c.is_identity());
        c.luma = vec![CurvePoint::new(0.0, 0.0), CurvePoint::new(1.0, 1.0)];
        assert!(c.is_identity());
        c.luma.insert(1, CurvePoint::new(0.5, 0.5));
        assert!(c.is_identity());
        // 端点が 0 と 1 でないと、範囲外の扱いによっては恒等にならないため、恒等とみなさない。
        c.luma = vec![CurvePoint::new(0.2, 0.2), CurvePoint::new(0.8, 0.8)];
        assert!(!c.is_identity());
        c.luma = vec![CurvePoint::new(0.0, 0.1), CurvePoint::new(1.0, 1.0)];
        assert!(!c.is_identity());
        c.luma.clear();
        c.parametric.darks = 5.0;
        assert!(!c.is_identity());
        // 1 本ずつの判定（公開の関数）。
        assert!(ToneCurve::points_are_identity(&[]));
        assert!(ToneCurve::points_are_identity(&[
            CurvePoint::new(0.0, 0.0),
            CurvePoint::new(0.25, 0.25),
            CurvePoint::new(1.0, 1.0),
        ]));
        assert!(!ToneCurve::points_are_identity(&[
            CurvePoint::new(0.0, 0.0),
            CurvePoint::new(0.5, 0.6),
            CurvePoint::new(1.0, 1.0),
        ]));
        assert!(!ToneCurve::points_are_identity(&[
            CurvePoint::new(0.0, 0.0),
            CurvePoint::new(0.9, 0.9),
        ]));
    }

    #[test]
    fn crop_rect_defaults_to_full() {
        let c = CropRect::default();
        assert!(c.is_full());
        assert_eq!(c.width(), 1.0);
        assert_eq!(c.height(), 1.0);
    }

    #[test]
    fn crop_rect_converts_to_long_side_coordinates() {
        // 横長（3:2）の全体は、G 座標では 1 × 2/3。
        let full = CropRect::FULL.to_g_coords(6000.0, 4000.0).unwrap();
        assert_eq!(full, [0.0, 0.0, 1.0, 4000.0 / 6000.0]);
        // 縦長では横が短い。
        let c = CropRect {
            left: 0.5,
            top: 0.25,
            right: 1.0,
            bottom: 0.75,
        };
        assert_eq!(c.to_g_coords(2.0, 4.0).unwrap(), [0.25, 0.25, 0.5, 0.75]);
        assert_eq!(c.to_g_coords(0.0, 4.0), None);
        assert_eq!(c.to_g_coords(f32::NAN, 4.0), None);
    }

    #[test]
    fn aspect_ratio_json_forms() {
        assert_eq!(
            serde_json::to_string(&AspectRatio::Original).unwrap(),
            "\"original\""
        );
        assert_eq!(
            serde_json::to_string(&AspectRatio::Ratio { w: 3, h: 2 }).unwrap(),
            r#"{"ratio":{"w":3,"h":2}}"#
        );
    }
}
