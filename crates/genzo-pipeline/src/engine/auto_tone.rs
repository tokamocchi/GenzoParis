//! 自動補正（DEV-32。露光量・コントラスト・ハイライト・シャドウ・白レベル・黒レベルを写真に合わせて決める。
//! [`Engine::auto_tone`]）。**仮実装**（目標の値・強さ・上限は、合成の画像と少数の実写の JPEG で決めた仮置き。
//! ARW の実写で見直す。決定事項ログ No.200・No.243）。
//!
//! # 考え方（2026-12-07 に作り直した。決定事項ログ No.243）
//!
//! **カメラの露出を信頼し、写真の欠点の根拠があるところだけを、控えめに直す**。前の方式（輝度の分布の黒・中間・白の
//! 3 点を、決まった目標に必ず合わせる）は「どの写真にも真っ白と真っ黒がある」とみなすので、白のない写真（ベージュの
//! 壁の前の人物など）で、いちばん明るい部分が白になるまで露光量と白レベルを上げ、極端に明るくなった。輝度の分布
//! だけでは「正しい露出の、白のない写真」と「露出不足の、白い写真」は区別できないので、区別できないときは変えない。
//!
//! - **露光量**: 中央値が暗いときだけ上げる（白の点が白飛びの手前に収まる範囲で、不足の一部だけ）。写真のどこにも
//!   明るい部分がない（白の点が表示の中間より暗い）ときは、露出不足とみなして白の点をそこまで上げる。下げるのは、
//!   白の点が白飛びの明るさを超えているときだけ（超えた分の一部）。中央値が明るいだけの写真（白い壁・雪・砂浜）は
//!   下げない。
//! - **ハイライト**: 白の点が白飛びの明るさを超えた分を戻す。明るい部分（上から 5% の明るさ）が白の近くに広がって
//!   いれば、その分の一部も下げる。
//! - **シャドウ**: 暗い部分（下から 25% の明るさ）が目標より暗ければ、不足の一部だけ上げる。
//! - **白レベル・黒レベル**: 白・黒の点が目標の **近く** にあるときだけ、差の一部を寄せる。目標から遠い写真（白・黒の
//!   ない写真）は動かさない。黒レベルは上げない。
//! - **コントラスト**: 範囲（白の点 − 黒の点）がはっきり狭いときだけ、少し上げる。
//!
//! # 方法
//!
//! 1. プレビューと同じ段階 A1（最終品質、長辺 `long_edge`）からステージ 9 だけを描いた **基準の画像**
//!    （[`Engine::mask_reference`]。露光量の前の B2。切り抜いた後の C の格子）の、画像の上の画素
//!    （回転で画像の外になった四隅を除く）の輝度 `Y`（BT.2020）の `L = log2(max(Y, 2^−16))` の分布を取る
//!    （[`LuminanceHistogram`]。1/32 段刻み）。今の露光量・コントラスト・トーンの値によらず、同じ写真・同じ
//!    WB・同じ切り抜きなら同じ値になる（ローカル補正・トーンカーブ・プロファイルは見ない）。
//! 2. 5 つの代表の明るさ（[`AutoToneStats`]）: 黒の点 `lo`（[`BLACK_PERCENTILE`]）・暗い部分 `q1`
//!    （[`SHADOW_PERCENTILE`]）・中央値 `mid`・明るい部分 `q3`（[`HIGHLIGHT_PERCENTILE`]）・白の点 `hi`
//!    （[`WHITE_PERCENTILE`]）を取り、[`ToneTargets`]（入力の種類ごとの目標。表示で同じ明るさになる値）と比べて、
//!    ステージ 10・11 の平らな部分の式（ガイドと画素が同じとみなす）で順に決める（[`solve_auto_tone`]）:
//!
//!    ```text
//!    L0 = log2(0.18)。目標の log2: Wc（白飛び）・W（白）・Wf（白の点の下限）・K（ハイライトの膝）・M（中間）・
//!    Q（暗い部分）・B（黒）
//!    コントラスト: 範囲 hi − lo に AUTO_ENDPOINT_REACH_EV を足しても目標の範囲 W − B より狭ければ、
//!                  γ = 1 + AUTO_CONTRAST_STRENGTH × ((W − B) / (hi − lo + reach) − 1)（上限 AUTO_CONTRAST_GAMMA_MAX。
//!                  狭めはしない）。スライダー = (γ − 1) / CONTRAST_STRENGTH × 100
//!    露光量:       x → L0 + γ·(x + EV − L0) で、中央値が M になる e_mid、白の点が Wc になる e_hi を求める。
//!                  e_mid ≥ 0（暗い）: room = max(0, e_hi + AUTO_WHITE_OVER_EV / γ)、
//!                    EV = AUTO_EXPOSURE_UP_STRENGTH × max(min(e_mid, room) − AUTO_EXPOSURE_DEADBAND_EV, 0)
//!                    EV = max(EV, AUTO_EXPOSURE_FLOOR_STRENGTH × max(Wf − hi, 0))   （明るい部分がない写真）
//!                    EV = min(EV, room, AUTO_EXPOSURE_UP_LIMIT_EV)
//!                  e_mid < 0（明るい）: EV = max(AUTO_EXPOSURE_DOWN_STRENGTH × max(e_mid, min(0, e_hi)),
//!                    −AUTO_EXPOSURE_DOWN_LIMIT_EV)                                   （白飛びがなければ 0）
//!    ハイライト:   露光量・コントラストの後の白の点が Wc より上なら、その分をハイライトの重み（ステージ 11 の σ）で
//!                  割った値。明るい部分 q3 が K より上なら、AUTO_HIGHLIGHTS_STRENGTH × その分 を重みで割った値
//!                  （AUTO_HIGHLIGHTS_SOFT_LIMIT まで）。大きいほうだけ下げる（−100 まで。上げない）
//!    シャドウ:     ハイライトの後の暗い部分 q1 が Q より下なら、AUTO_SHADOWS_STRENGTH × その分 をシャドウの重みで
//!                  割った値だけ上げる（AUTO_SHADOWS_LIMIT まで。下げない）
//!    白レベル:     ハイライト・シャドウの後の白の点が W より下なら、AUTO_ENDPOINT_STRENGTH × 差 × 近さ を、白の重み
//!                  （AUTO_WHITES_MIN_REACH_EV 以上とみなす）で割った値だけ上げる（AUTO_WHITES_UP_LIMIT まで）。
//!                  Wc より上なら、その分を白の重みで割った値だけ下げる（AUTO_WHITES_DOWN_LIMIT まで）。間は 0
//!    黒レベル:     黒の点が B より上なら、AUTO_ENDPOINT_STRENGTH × 差 × 近さ（AUTO_BLACKS_MAX_EV まで）を、黒の重み
//!                  （AUTO_BLACKS_MIN_REACH_EV 以上とみなす）で割った値だけ下げる。上げない
//!    近さ:         差 d と、目標ごとの届く範囲 r（ToneTargets の white_reach_ev・black_reach_ev）について、
//!                  d ≤ AUTO_ENDPOINT_FULL_FRACTION × r で 1、d ≥ r で 0、間は線形
//!    ```
//!
//!    各段で、前の段の値を丸めた（スライダーは整数、露光量は 0.01 段）後の効果を次の段の代表の明るさに
//!    反映する。
//!
//! # 決めごと
//!
//! - **適用はしない**: 値を返すだけ（WB のスポイトと同じ）。UI・CLI が設定に入れて履歴に 1 件記録する。
//! - **目標**（[`ToneTargets`]）: RAW 以外（ディスプレイ参照。ステージ 15 は恒等）は表示の輝度そのもの。RAW
//!   （シーン参照）は、ステージ 15 の基本カーブで同じ表示の輝度になるシーンの輝度（単体テストで確かめる）:
//!
//!   | 目標 | 表示の輝度（sRGB の 8bit） | RAW のシーンの輝度 |
//!   |---|---|---|
//!   | 白飛び `white_clip` | 0.98（253） | 0.85 |
//!   | 白 `white` | 0.90（243） | 0.55 |
//!   | ハイライトの膝 `highlight_knee` | 0.80（231） | 0.385 |
//!   | 白の点の下限 `white_floor` | 0.50（188） | 0.18 |
//!   | 中間 `mid` | 0.18（118） | 0.0731（= 0.18 / 2^1.3） |
//!   | 暗い部分 `shadow` | 0.054（66） | 0.0318 |
//!   | 黒 `black` | 0.003（10） | 0.005 |
//!
//!   **仮置き**。
//! - **代表の明るさ**: 黒は下から 0.5%、白は上から 0.5%（鏡面の反射・光源が白の点を決めないように）、暗い部分は
//!   下から 25%、明るい部分は上から 5%、中間は中央値。**仮置き**。
//! - **変えない写真がある**: 欠点の根拠がなければ、6 つの値はすべて 0（「今の値と同じです」になりうる）。
//! - **求められない写真**: 画像の上の画素が 1 つもなければ [`PipelineError::InvalidArgument`]。真っ黒な写真
//!   （すべて 2^−16 以下）でも値は求まる（露光量は上限）。
//! - 返す値は genzo-model の `ranges` に収める（露光量 ±5、ほかは ±100）。

use genzo_model::DevelopSettings;
use genzo_model::develop::ranges;

use super::{Engine, PhotoSource};
use crate::error::{PipelineError, Result};
use crate::finish::exposure::CONTRAST_STRENGTH;
use crate::finish::tone::{
    BLACKS_CENTER_EV, BLACKS_MAX_EV, BLACKS_WIDTH_EV, HIGHLIGHTS_CENTER_EV, HIGHLIGHTS_MAX_EV,
    HIGHLIGHTS_WIDTH_EV, SHADOWS_CENTER_EV, SHADOWS_MAX_EV, SHADOWS_WIDTH_EV, WHITES_CENTER_EV,
    WHITES_MAX_EV, WHITES_WIDTH_EV,
};
use crate::finish::{LOG2_MIDDLE_GRAY, luminance};
use crate::sanitize::safe_log2;
use crate::stage::InputKind;

/// 黒の点の百分位（下から）。仮置き。
pub const BLACK_PERCENTILE: f64 = 0.005;
/// 暗い部分の百分位（下から）。仮置き。
pub const SHADOW_PERCENTILE: f64 = 0.25;
/// 明るい部分の百分位（下から）。仮置き。
pub const HIGHLIGHT_PERCENTILE: f64 = 0.95;
/// 白の点の百分位（下から）。仮置き。
pub const WHITE_PERCENTILE: f64 = 0.995;
/// 露光量を上げる上限（段）。仮置き。
pub const AUTO_EXPOSURE_UP_LIMIT_EV: f32 = 2.0;
/// 露光量を下げる上限（段）。仮置き。
pub const AUTO_EXPOSURE_DOWN_LIMIT_EV: f32 = 1.0;
/// 中央値の不足がこの段数より小さければ、露光量を上げない（場面ごとの明るさの違いとみなす）。仮置き。
pub const AUTO_EXPOSURE_DEADBAND_EV: f32 = 0.3;
/// 中央値の不足のうち、露光量で直す割合。仮置き。
pub const AUTO_EXPOSURE_UP_STRENGTH: f32 = 0.6;
/// 白の点が下限（[`ToneTargets::white_floor`]）より暗い分のうち、露光量で直す割合。仮置き。
pub const AUTO_EXPOSURE_FLOOR_STRENGTH: f32 = 0.8;
/// 白の点が白飛びの明るさを超えた分のうち、露光量で直す割合（残りはハイライトで戻す）。仮置き。
pub const AUTO_EXPOSURE_DOWN_STRENGTH: f32 = 0.5;
/// 露光量を上げるとき、白の点が白飛びの明るさより上に出てよい段数（ハイライトで戻せる分）。仮置き。
pub const AUTO_WHITE_OVER_EV: f32 = 0.5;
/// コントラストで範囲を広げるときの傾きの上限（1.08 → スライダー +20）。仮置き。
pub const AUTO_CONTRAST_GAMMA_MAX: f32 = 1.08;
/// 範囲の不足のうち、コントラストで直す割合。仮置き。
pub const AUTO_CONTRAST_STRENGTH: f32 = 0.5;
/// 範囲がこの段数だけ目標より狭くても、コントラストを上げない。仮置き。
pub const AUTO_ENDPOINT_REACH_EV: f32 = 2.0;
/// 明るい部分がハイライトの膝を超えた分のうち、ハイライトで下げる割合。仮置き。
pub const AUTO_HIGHLIGHTS_STRENGTH: f32 = 0.5;
/// 明るい部分の広がりだけで下げるハイライトの上限（スライダーの大きさ）。仮置き。
pub const AUTO_HIGHLIGHTS_SOFT_LIMIT: f32 = 50.0;
/// 暗い部分の不足のうち、シャドウで上げる割合。仮置き。
pub const AUTO_SHADOWS_STRENGTH: f32 = 0.5;
/// シャドウの上限（スライダー）。仮置き。
pub const AUTO_SHADOWS_LIMIT: f32 = 60.0;
/// 白・黒の点と目標の差のうち、白レベル・黒レベルで寄せる割合。仮置き。
pub const AUTO_ENDPOINT_STRENGTH: f32 = 0.5;
/// 白・黒の点と目標の差が、届く範囲のこの割合までなら、近さを 1 とする。仮置き。
pub const AUTO_ENDPOINT_FULL_FRACTION: f32 = 0.4;
/// 白レベルを上げる上限（スライダー）。仮置き。
pub const AUTO_WHITES_UP_LIMIT: f32 = 40.0;
/// 白レベルを下げる上限（スライダーの大きさ）。仮置き。
pub const AUTO_WHITES_DOWN_LIMIT: f32 = 60.0;
/// 白レベルを上げるとき、白の重みをこの段数以上とみなす（重みの小さい明るさで、値が大きくなりすぎないように）。仮置き。
pub const AUTO_WHITES_MIN_REACH_EV: f32 = 0.5;
/// 黒レベルで黒の点を下げる段数の上限。仮置き。
pub const AUTO_BLACKS_MAX_EV: f32 = 0.3;
/// 黒レベルを下げるとき、黒の重みをこの段数以上とみなす（同上。上限と合わせて、スライダーは −40 まで）。仮置き。
pub const AUTO_BLACKS_MIN_REACH_EV: f32 = 0.75;

/// 輝度の分布の log2 の下限（`2^−16`。[`crate::sanitize::LOG_FLOOR`]）。
const HIST_MIN: f32 = -16.0;
/// 輝度の分布の log2 の上限（これより明るい画素は最後の区間に入れる）。
const HIST_MAX: f32 = 8.0;
/// 1 段あたりの区間の数。
const HIST_BINS_PER_EV: usize = 32;
/// 区間の数。
const HIST_BINS: usize = ((HIST_MAX - HIST_MIN) as usize) * HIST_BINS_PER_EV;

/// 自動補正の結果の値（そのまま設定に入れられる。genzo-model の `ranges` に収めた値）。
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct AutoToneValues {
    /// 露光量（EV。0.01 段に丸めた値）。
    pub exposure_ev: f32,
    /// コントラスト（整数。0 以上）。
    pub contrast: f32,
    /// ハイライト（整数。0 以下）。
    pub highlights: f32,
    /// シャドウ（整数。0 以上）。
    pub shadows: f32,
    /// 白レベル（整数）。
    pub whites: f32,
    /// 黒レベル（整数）。
    pub blacks: f32,
}

impl AutoToneValues {
    /// 設定に入れる（露光量・コントラスト・ハイライト・シャドウ・白レベル・黒レベルだけを置き換える）。
    pub fn apply(&self, settings: &mut DevelopSettings) {
        settings.exposure_ev = self.exposure_ev;
        settings.contrast = self.contrast;
        settings.tone.highlights = self.highlights;
        settings.tone.shadows = self.shadows;
        settings.tone.whites = self.whites;
        settings.tone.blacks = self.blacks;
    }
}

/// 自動補正に使った代表の明るさ（log2 の輝度。露光量の前の B2）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AutoToneStats {
    /// 数えた画素の数（画像の上の画素）。
    pub samples: u64,
    /// 黒の点（下から [`BLACK_PERCENTILE`]）。
    pub black_log2: f32,
    /// 暗い部分（下から [`SHADOW_PERCENTILE`]）。
    pub shadow_log2: f32,
    /// 中央値。
    pub median_log2: f32,
    /// 明るい部分（下から [`HIGHLIGHT_PERCENTILE`]）。
    pub highlight_log2: f32,
    /// 白の点（下から [`WHITE_PERCENTILE`]）。
    pub white_log2: f32,
}

/// 自動補正の結果（[`Engine::auto_tone`]）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AutoTonePick {
    /// 値。
    pub values: AutoToneValues,
    /// 代表の明るさ。
    pub stats: AutoToneStats,
}

/// 入力の種類ごとの目標（露光量の前の輝度。モジュールの doc の「決めごと」の表）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ToneTargets {
    /// 白飛びとみなす白の点の輝度（これより上はハイライト・露光量で戻す）。
    pub white_clip: f32,
    /// 白レベルで寄せる白の点の目標の輝度。
    pub white: f32,
    /// 白の点が `white` よりこの段数以上暗ければ、白レベルを動かさない（白のない写真）。
    pub white_reach_ev: f32,
    /// 白の点の下限の輝度（これより暗ければ、明るい部分のない露出不足の写真とみなす）。
    pub white_floor: f32,
    /// ハイライトの膝の輝度（明るい部分がこれより上なら、ハイライトを下げる）。
    pub highlight_knee: f32,
    /// 中央値の目標の輝度（これより暗いときだけ露光量を上げる）。
    pub mid: f32,
    /// 暗い部分の目標の輝度（これより暗ければシャドウを上げる）。
    pub shadow: f32,
    /// 黒の点の目標の輝度。
    pub black: f32,
    /// 黒の点が `black` よりこの段数以上明るければ、黒レベルを動かさない（黒のない写真）。
    pub black_reach_ev: f32,
}

impl ToneTargets {
    /// RAW（シーン参照。ステージ 15 の基本カーブを通る）の目標。仮置き。
    pub const SCENE_REFERRED: Self = Self {
        white_clip: 0.85,
        white: 0.55,
        white_reach_ev: 1.25,
        white_floor: 0.18,
        highlight_knee: 0.385,
        mid: 0.18 / 2.462_288_8, // 0.18 / 2^1.3
        shadow: 0.0318,
        black: 0.005,
        black_reach_ev: 3.0,
    };
    /// RAW 以外（ディスプレイ参照。ステージ 15 は恒等）の目標。仮置き。届く範囲は、基本カーブの肩（白）・
    /// 裾（黒）の対数の傾きの分だけ RAW と違う。
    pub const DISPLAY_REFERRED: Self = Self {
        white_clip: 0.98,
        white: 0.9,
        white_reach_ev: 0.65,
        white_floor: 0.5,
        highlight_knee: 0.8,
        mid: 0.18,
        shadow: 0.054,
        black: 0.003,
        black_reach_ev: 4.5,
    };

    /// 入力の種類の目標。
    pub const fn for_input(kind: InputKind) -> Self {
        match kind {
            InputKind::SceneReferred => Self::SCENE_REFERRED,
            InputKind::DisplayReferred => Self::DISPLAY_REFERRED,
        }
    }
}

/// 輝度の log2 の分布（1/32 段刻み。−16〜8 段）。
#[derive(Debug, Clone)]
pub struct LuminanceHistogram {
    counts: Vec<u64>,
    total: u64,
}

impl Default for LuminanceHistogram {
    fn default() -> Self {
        Self::new()
    }
}

impl LuminanceHistogram {
    /// 空の分布。
    pub fn new() -> Self {
        Self {
            counts: vec![0; HIST_BINS],
            total: 0,
        }
    }

    /// 画素（B2）を 1 つ数える。
    #[inline]
    pub fn add(&mut self, rgb: [f32; 3]) {
        self.add_log2(safe_log2(luminance(rgb)));
    }

    /// log2 の輝度を 1 つ数える。
    #[inline]
    pub fn add_log2(&mut self, l: f32) {
        let bin = ((l - HIST_MIN) * HIST_BINS_PER_EV as f32).floor();
        let bin = if bin.is_nan() {
            0
        } else {
            (bin as i64).clamp(0, HIST_BINS as i64 - 1) as usize
        };
        self.counts[bin] += 1;
        self.total += 1;
    }

    /// 数えた画素の数。
    pub fn total(&self) -> u64 {
        self.total
    }

    /// 百分位 `p`（0〜1）の log2 の輝度（区間の中で線形に補間する）。画素がなければ `None`。
    pub fn percentile(&self, p: f64) -> Option<f32> {
        if self.total == 0 {
            return None;
        }
        let want = (p.clamp(0.0, 1.0) * self.total as f64).max(f64::EPSILON);
        let mut before = 0u64;
        for (i, &c) in self.counts.iter().enumerate() {
            if c == 0 {
                continue;
            }
            let after = before + c;
            if (after as f64) >= want {
                let frac = ((want - before as f64) / c as f64).clamp(0.0, 1.0);
                let lo = HIST_MIN + i as f32 / HIST_BINS_PER_EV as f32;
                return Some(lo + frac as f32 / HIST_BINS_PER_EV as f32);
            }
            before = after;
        }
        Some(HIST_MAX)
    }
}

/// σ(z) = 1 / (1 + exp2(−z))（ステージ 11 と同じ）。
#[inline]
fn sigmoid2(z: f32) -> f32 {
    1.0 / (1.0 + (-z).exp2())
}

/// ハイライト +100 が、局所の明るさ `b`（中間グレーからの段数）の平らな部分を動かす段数。
fn highlights_reach(b: f32) -> f32 {
    HIGHLIGHTS_MAX_EV * sigmoid2((b - HIGHLIGHTS_CENTER_EV) / HIGHLIGHTS_WIDTH_EV)
}

/// シャドウ +100 の同上。
fn shadows_reach(b: f32) -> f32 {
    SHADOWS_MAX_EV * sigmoid2(-(b - SHADOWS_CENTER_EV) / SHADOWS_WIDTH_EV)
}

/// 白レベル +100 が、画素の明るさ `l1`（中間グレーからの段数）を動かす段数。
fn whites_reach(l1: f32) -> f32 {
    WHITES_MAX_EV * sigmoid2((l1 - WHITES_CENTER_EV) / WHITES_WIDTH_EV)
}

/// 黒レベル +100 の同上。
fn blacks_reach(l1: f32) -> f32 {
    BLACKS_MAX_EV * sigmoid2(-(l1 - BLACKS_CENTER_EV) / BLACKS_WIDTH_EV)
}

/// `need` 段を動かすのに要るスライダーの値（−1〜1。`reach` が 0 以下なら 0）。
fn ratio(need: f32, reach: f32) -> f32 {
    if reach > 0.0 && need.is_finite() {
        (need / reach).clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

/// スライダー（−1〜1）を整数のスライダーの値に丸める（`−0` は `0` にする。表示・JSON に `-0` を出さない）。
fn slider(unit: f32) -> f32 {
    ranges::SLIDER.clamp_or((unit * 100.0).round(), 0.0) + 0.0
}

/// 差 `d`（0 以上）の、届く範囲 `reach` に対する近さ（モジュールの doc の「近さ」。1 = 近い、0 = 届かない）。
fn nearness(d: f32, reach: f32) -> f32 {
    let full = AUTO_ENDPOINT_FULL_FRACTION * reach;
    if reach > full && d.is_finite() {
        ((reach - d) / (reach - full)).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// 代表の明るさ（log2 の輝度。`stats` の黒・暗い部分・中央値・明るい部分・白）から値を決める（モジュールの doc の
/// 「方法」の 2）。純粋な関数（`stats.samples` は見ない）。
pub fn solve_auto_tone(targets: ToneTargets, stats: &AutoToneStats) -> AutoToneValues {
    let l0 = LOG2_MIDDLE_GRAY;
    let wc = targets.white_clip.log2();
    let w = targets.white.log2();
    let wf = targets.white_floor.log2();
    let knee = targets.highlight_knee.log2();
    let m = targets.mid.log2();
    let q = targets.shadow.log2();
    let b = targets.black.log2();
    let (lo, q1, mid, q3, hi) = (
        stats.black_log2,
        stats.shadow_log2,
        stats.median_log2,
        stats.highlight_log2,
        stats.white_log2,
    );
    // 1. コントラスト（範囲がはっきり狭ければ、少し広げる）。
    let range = hi - lo;
    let gamma = if range > 0.0 {
        let want = (w - b) / (range + AUTO_ENDPOINT_REACH_EV);
        (1.0 + AUTO_CONTRAST_STRENGTH * (want - 1.0)).clamp(1.0, AUTO_CONTRAST_GAMMA_MAX)
    } else {
        1.0
    };
    let contrast = slider((gamma - 1.0) / CONTRAST_STRENGTH).max(0.0) + 0.0;
    let gamma = 1.0 + CONTRAST_STRENGTH * contrast / 100.0;
    // 2. 露光量。`f32::max` / `min` は NaN でない方を返す（代表の明るさが NaN でも落ちない。`clamp` は NaN の
    //    境界で panic するので、境界が定数のところだけで使う）。
    let e_mid = (m - l0) / gamma + l0 - mid;
    let e_hi = (wc - l0) / gamma + l0 - hi;
    let ev = if e_mid >= 0.0 {
        // 暗い: 白の点が白飛びの手前に収まる範囲で、不足の一部だけ上げる。明るい部分がなければ、下限まで上げる。
        let room = (e_hi + AUTO_WHITE_OVER_EV / gamma).max(0.0);
        let by_mid =
            AUTO_EXPOSURE_UP_STRENGTH * (e_mid.min(room) - AUTO_EXPOSURE_DEADBAND_EV).max(0.0);
        let by_floor = AUTO_EXPOSURE_FLOOR_STRENGTH * (wf - hi).max(0.0);
        by_mid
            .max(by_floor)
            .min(room)
            .min(AUTO_EXPOSURE_UP_LIMIT_EV)
    } else {
        // 明るい: 白の点が白飛びの明るさを超えた分の一部だけ下げる（超えていなければ 0）。
        (AUTO_EXPOSURE_DOWN_STRENGTH * e_mid.max(e_hi.min(0.0))).max(-AUTO_EXPOSURE_DOWN_LIMIT_EV)
    };
    let exposure_ev = ranges::EXPOSURE_EV.clamp_or((ev * 100.0).round() / 100.0, 0.0) + 0.0;
    let map = |x: f32| l0 + gamma * (x + exposure_ev - l0);
    let (hi2, q32, q12, lo2) = (map(hi), map(q3), map(q1), map(lo));
    // 3. ハイライト（白飛びの分を戻す。明るい部分が白の近くに広がっていれば、その一部も下げる）。
    let over = hi2 - wc;
    let hard = if over > 0.0 {
        ratio(over, highlights_reach(hi2 - l0))
    } else {
        0.0
    };
    let spread = q32 - knee;
    let soft = if spread > 0.0 {
        ratio(
            AUTO_HIGHLIGHTS_STRENGTH * spread,
            highlights_reach(q32 - l0),
        )
        .min(AUTO_HIGHLIGHTS_SOFT_LIMIT / 100.0)
    } else {
        0.0
    };
    let highlights = slider(-hard.max(soft)).min(0.0) + 0.0;
    let h = highlights / 100.0;
    let after_h = |x: f32| x + h * highlights_reach(x - l0);
    let (hi3, q13, lo3) = (after_h(hi2), after_h(q12), after_h(lo2));
    // 4. シャドウ（暗い部分が目標より暗ければ、不足の一部だけ上げる）。
    let deficit = q - q13;
    let s = if deficit > 0.0 {
        ratio(AUTO_SHADOWS_STRENGTH * deficit, shadows_reach(q13 - l0))
            .min(AUTO_SHADOWS_LIMIT / 100.0)
    } else {
        0.0
    };
    let shadows = slider(s).max(0.0) + 0.0;
    let s = shadows / 100.0;
    let after_s = |x: f32| x + s * shadows_reach(x - l0);
    let (hi4, lo4) = (after_s(hi3), after_s(lo3));
    // 5. 白レベル（白の点が目標の近くにあれば寄せる。白飛びの明るさを超えていれば下げる）。
    let gap = w - hi4;
    let wv = if gap > 0.0 {
        let need = AUTO_ENDPOINT_STRENGTH * gap * nearness(gap, targets.white_reach_ev);
        (need / whites_reach(hi4 - l0).max(AUTO_WHITES_MIN_REACH_EV))
            .min(AUTO_WHITES_UP_LIMIT / 100.0)
    } else if hi4 > wc {
        ratio(wc - hi4, whites_reach(hi4 - l0)).max(-AUTO_WHITES_DOWN_LIMIT / 100.0)
    } else {
        0.0
    };
    let whites = slider(wv);
    let lo5 = lo4 + whites / 100.0 * whites_reach(lo4 - l0);
    // 6. 黒レベル（黒の点が目標の近くにあれば寄せる。上げない）。
    let lift = lo5 - b;
    let bv = if lift > 0.0 {
        let need = (AUTO_ENDPOINT_STRENGTH * lift * nearness(lift, targets.black_reach_ev))
            .min(AUTO_BLACKS_MAX_EV);
        -need / blacks_reach(lo5 - l0).max(AUTO_BLACKS_MIN_REACH_EV)
    } else {
        0.0
    };
    let blacks = slider(bv).min(0.0) + 0.0;
    AutoToneValues {
        exposure_ev,
        contrast,
        highlights,
        shadows,
        whites,
        blacks,
    }
}

impl Engine {
    /// 自動補正の値を求める（モジュールの doc の「方法」）。設定は変えない。`long_edge` はプレビューの長辺
    /// （ふつうは [`crate::EngineConfig::preview_long_edge`]。A1 がキャッシュにあればそれを使う）。
    ///
    /// エラー: 処理バージョンを扱えない、A1 を作れない、画像の上の画素がない（[`PipelineError::InvalidArgument`]）。
    pub fn auto_tone(
        &self,
        source: &PhotoSource,
        settings: &DevelopSettings,
        long_edge: u32,
    ) -> Result<AutoTonePick> {
        let r = self.mask_reference(source, settings, long_edge, false)?;
        let g = &r.geometry;
        let (w, h) = g.output_size();
        let data = r.tile.image.data();
        let mut hist = LuminanceHistogram::new();
        for y in 0..h {
            let row = &data[(y * w) as usize..((y + 1) * w) as usize];
            for (x, p) in row.iter().enumerate() {
                if g.c_pixel_outside_image(x as i64, i64::from(y)) {
                    continue;
                }
                hist.add(*p);
            }
        }
        let (Some(lo), Some(q1), Some(mid), Some(q3), Some(hi)) = (
            hist.percentile(BLACK_PERCENTILE),
            hist.percentile(SHADOW_PERCENTILE),
            hist.percentile(0.5),
            hist.percentile(HIGHLIGHT_PERCENTILE),
            hist.percentile(WHITE_PERCENTILE),
        ) else {
            return Err(PipelineError::InvalidArgument(
                "画像の上の画素がないため、自動補正を求められません".to_owned(),
            ));
        };
        let targets = ToneTargets::for_input(r.input_kind);
        let stats = AutoToneStats {
            samples: hist.total(),
            black_log2: lo,
            shadow_log2: q1,
            median_log2: mid,
            highlight_log2: q3,
            white_log2: hi,
        };
        Ok(AutoTonePick {
            values: solve_auto_tone(targets, &stats),
            stats,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::finish::scene_to_display::SceneToDisplayCurve;

    const T: ToneTargets = ToneTargets::SCENE_REFERRED;
    const D: ToneTargets = ToneTargets::DISPLAY_REFERRED;

    /// 代表の明るさ（log2。黒・暗い部分・中央値・明るい部分・白）。
    fn levels(lo: f32, q1: f32, mid: f32, q3: f32, hi: f32) -> AutoToneStats {
        AutoToneStats {
            samples: 1000,
            black_log2: lo,
            shadow_log2: q1,
            median_log2: mid,
            highlight_log2: q3,
            white_log2: hi,
        }
    }

    /// 5 つの代表の明るさが、目標ちょうどの写真。
    fn at_targets(t: ToneTargets) -> AutoToneStats {
        levels(
            t.black.log2(),
            t.shadow.log2(),
            t.mid.log2(),
            t.highlight_knee.log2(),
            t.white.log2(),
        )
    }

    /// 全体を `ev` 段だけ明るくした写真。
    fn shifted(s: AutoToneStats, ev: f32) -> AutoToneStats {
        levels(
            s.black_log2 + ev,
            s.shadow_log2 + ev,
            s.median_log2 + ev,
            s.highlight_log2 + ev,
            s.white_log2 + ev,
        )
    }

    /// お送りいただいた実写（ベージュの壁の前の人物。白も黒い面もほとんどない）の代表の明るさ。RAW とみなした
    /// 値（表示の輝度を基本カーブの逆でシーンの輝度に戻した）と、JPEG とみなした値。
    const WALL_RAW: [f32; 5] = [-7.71, -3.30, -3.02, -2.58, -2.49];
    const WALL_JPEG: [f32; 5] = [-8.52, -1.87, -1.55, -1.12, -1.03];

    fn from5(v: [f32; 5]) -> AutoToneStats {
        levels(v[0], v[1], v[2], v[3], v[4])
    }

    #[test]
    fn targets_match_the_scene_to_display_curve() {
        // RAW の目標は、基本カーブで、RAW 以外の目標と同じ表示の輝度になる（モジュールの doc の表）。
        let curve = SceneToDisplayCurve::v1();
        assert!((T.mid - 0.18 / 1.3f32.exp2()).abs() < 1e-6);
        for (name, scene, display) in [
            ("white_clip", T.white_clip, D.white_clip),
            ("white", T.white, D.white),
            ("white_floor", T.white_floor, D.white_floor),
            ("highlight_knee", T.highlight_knee, D.highlight_knee),
            ("mid", T.mid, D.mid),
            ("shadow", T.shadow, D.shadow),
            ("black", T.black, D.black),
        ] {
            let got = curve.eval(f64::from(scene));
            let rel = (got / f64::from(display) - 1.0).abs();
            assert!(rel < 0.03, "{name}: {scene} → {got}（目標 {display}）");
        }
        for t in [T, D] {
            let ordered = t.black < t.shadow
                && t.shadow < t.mid
                && t.mid < t.white_floor
                && t.white_floor < t.highlight_knee
                && t.highlight_knee < t.white
                && t.white < t.white_clip
                && t.white_clip < 1.0;
            assert!(ordered, "{t:?}");
            assert!(t.white_reach_ev > 0.0 && t.black_reach_ev > 0.0, "{t:?}");
        }
        assert_eq!(ToneTargets::for_input(InputKind::SceneReferred), T);
        assert_eq!(ToneTargets::for_input(InputKind::DisplayReferred), D);
    }

    #[test]
    fn a_photo_already_at_the_targets_gets_no_change() {
        for t in [T, D] {
            let v = solve_auto_tone(t, &at_targets(t));
            assert_eq!(v, AutoToneValues::default());
            // 0 は `−0` ではない（CLI・JSON に `-0` を出さない）。
            for x in [
                v.exposure_ev,
                v.contrast,
                v.highlights,
                v.shadows,
                v.whites,
                v.blacks,
            ] {
                assert!(x.is_sign_positive(), "{v:?}");
            }
        }
    }

    #[test]
    fn a_well_exposed_photo_without_whites_is_left_alone() {
        // 前の方式では露光量 +1.59・コントラスト +25・白レベル +100・黒レベル −100 になり、壁が白く飛んだ写真。
        // 中央値は中間より明るく、白の点は白よりずっと暗い（白のない写真）。どれも動かさない。
        assert_eq!(
            solve_auto_tone(T, &from5(WALL_RAW)),
            AutoToneValues::default()
        );
        assert_eq!(
            solve_auto_tone(D, &from5(WALL_JPEG)),
            AutoToneValues::default()
        );
        // 1 段明るく撮った同じ写真（白飛びはない）でも、露光量は下げない。
        for (t, v) in [(T, WALL_RAW), (D, WALL_JPEG)] {
            let r = solve_auto_tone(t, &shifted(from5(v), 0.5));
            assert_eq!((r.exposure_ev, r.highlights, r.shadows), (0.0, 0.0, 0.0));
            assert!(r.whites <= AUTO_WHITES_UP_LIMIT, "{r:?}");
        }
    }

    #[test]
    fn a_photo_with_no_bright_part_is_treated_as_underexposed() {
        // 同じ写真を 1.5 段暗く撮った: 中央値の不足は小さい（0.75 段）が、白の点が下限より 1.5 段暗い。
        // 露光量 = AUTO_EXPOSURE_FLOOR_STRENGTH × 1.52 ≒ 1.21。白レベルは動かさない。
        let v = solve_auto_tone(T, &shifted(from5(WALL_RAW), -1.5));
        assert!((v.exposure_ev - 1.21).abs() < 0.02, "{v:?}");
        assert_eq!((v.highlights, v.whites), (0.0, 0.0), "{v:?}");
        let v = solve_auto_tone(D, &shifted(from5(WALL_JPEG), -2.0));
        assert!(v.exposure_ev > 1.0 && v.exposure_ev < 2.0, "{v:?}");
    }

    #[test]
    fn a_uniformly_underexposed_photo_gets_part_of_the_exposure_back() {
        // 2 段暗い: 露光量は (2 − 0.3) × 0.6 = 1.02（すべては戻さない）。残りの暗い部分はシャドウが補う。
        let v = solve_auto_tone(T, &shifted(at_targets(T), -2.0));
        assert!((v.exposure_ev - 1.02).abs() < 0.011, "{v:?}");
        assert!(v.shadows > 0.0 && v.shadows <= AUTO_SHADOWS_LIMIT, "{v:?}");
        assert_eq!((v.contrast, v.highlights), (0.0, 0.0), "{v:?}");
        assert!(v.blacks <= 0.0, "{v:?}");
        // 不足が小さい（0.3 段まで）なら、露光量は変えない。
        let v = solve_auto_tone(T, &shifted(at_targets(T), -0.25));
        assert_eq!(v.exposure_ev, 0.0, "{v:?}");
        // 暗いほど露光量は多いが、上限（+2 段）で止まる。
        let a = solve_auto_tone(T, &shifted(at_targets(T), -1.0)).exposure_ev;
        let b = solve_auto_tone(T, &shifted(at_targets(T), -3.0)).exposure_ev;
        assert!(0.0 < a && a < b && b < AUTO_EXPOSURE_UP_LIMIT_EV, "{a} {b}");
        let v = solve_auto_tone(T, &shifted(at_targets(T), -6.0));
        assert_eq!(v.exposure_ev, AUTO_EXPOSURE_UP_LIMIT_EV, "{v:?}");
        assert_eq!(v.shadows, AUTO_SHADOWS_LIMIT, "{v:?}");
    }

    #[test]
    fn a_dark_subject_against_a_bright_sky_is_lifted_with_shadows() {
        // 逆光: 白の点は白飛びの手前（空）、中央値は 2.5 段暗く、暗い部分は 3 段暗い。露光量は白の点が白飛びの
        // 明るさ + 0.5 段を超えない範囲（ここでは 0.6 × (0.6 − 0.3) ≒ 0.18）まで、暗い部分はシャドウで補う。
        let wc = T.white_clip.log2();
        let s = levels(
            T.black.log2() - 1.0,
            T.shadow.log2() - 3.0,
            T.mid.log2() - 2.5,
            wc - 0.3,
            wc - 0.1,
        );
        let v = solve_auto_tone(T, &s);
        assert!(v.exposure_ev > 0.0 && v.exposure_ev <= 0.3, "{v:?}");
        assert!(v.highlights < 0.0, "{v:?}");
        assert_eq!(v.shadows, AUTO_SHADOWS_LIMIT, "{v:?}");
        // シャドウで少し持ち上がった黒の点は、黒レベルでほとんど動かさない。
        assert_eq!(v.contrast, 0.0, "{v:?}");
        assert!((-5.0..=0.0).contains(&v.blacks), "{v:?}");
    }

    #[test]
    fn a_high_key_photo_is_not_pulled_down() {
        // 雪: 中央値が中間より 2 段明るく、白の点は白の少し下。白飛びはないので露光量は下げない。
        let m = T.mid.log2();
        let s = levels(
            m - 2.0,
            m + 1.5,
            m + 2.0,
            T.highlight_knee.log2() - 0.1,
            T.white.log2() - 0.1,
        );
        let v = solve_auto_tone(T, &s);
        assert_eq!((v.exposure_ev, v.highlights, v.shadows), (0.0, 0.0, 0.0));
        assert!(v.whites > 0.0 && v.whites <= AUTO_WHITES_UP_LIMIT, "{v:?}");
    }

    #[test]
    fn blown_highlights_are_pulled_back() {
        // 中央値が明るく、白の点が白飛びの明るさを 0.4 段超えている: 露光量は超えた分の半分（−0.2）、残りは
        // ハイライト。
        let m = T.mid.log2();
        let wc = T.white_clip.log2();
        let s = levels(T.black.log2(), m, m + 1.0, wc, wc + 0.4);
        let v = solve_auto_tone(T, &s);
        assert!((v.exposure_ev + 0.2).abs() < 0.011, "{v:?}");
        assert!(v.highlights < 0.0, "{v:?}");
        assert_eq!(v.shadows, 0.0, "{v:?}");
        // 暗い部分が目標ちょうどなら、露光量を下げた分だけシャドウで補う。
        let s = levels(T.black.log2(), T.shadow.log2(), m + 1.0, wc, wc + 0.4);
        let v = solve_auto_tone(T, &s);
        assert!(v.exposure_ev < 0.0 && v.shadows > 0.0, "{v:?}");
        // 露光量を下げるのは上限（−1 段）まで。
        let s = levels(T.black.log2(), T.shadow.log2(), m + 4.0, wc + 3.0, wc + 3.0);
        let v = solve_auto_tone(T, &s);
        assert_eq!(v.exposure_ev, -AUTO_EXPOSURE_DOWN_LIMIT_EV, "{v:?}");
        assert_eq!(v.highlights, -100.0, "{v:?}");
        assert_eq!(v.whites, -AUTO_WHITES_DOWN_LIMIT, "{v:?}");
        // 中央値が暗い写真の白飛び（夜景の光源）は、露光量を変えず、ハイライトで戻す。
        let s = levels(T.black.log2(), T.shadow.log2(), m - 2.0, wc - 2.0, wc + 0.6);
        let v = solve_auto_tone(T, &s);
        assert_eq!(v.exposure_ev, 0.0, "{v:?}");
        assert!(v.highlights < 0.0, "{v:?}");
    }

    #[test]
    fn a_clearly_low_contrast_photo_gets_a_little_contrast() {
        // かすみ: 範囲が 3 段しかない。コントラストは上限（+20）。白・黒の点は目標から遠いので、白レベルは
        // 動かさず、黒レベルは少しだけ下げる。
        let m = T.mid.log2();
        let v = solve_auto_tone(T, &levels(m - 1.5, m - 0.5, m, m + 1.0, m + 1.5));
        assert_eq!(v.contrast, 20.0, "{v:?}");
        assert_eq!((v.highlights, v.whites), (0.0, 0.0), "{v:?}");
        assert!(v.blacks < 0.0 && v.blacks >= -40.0, "{v:?}");
        // ふつうの範囲（5 段以上）ではコントラストは上げない（狭めもしない）。
        let v = solve_auto_tone(T, &levels(m - 3.0, m - 1.0, m, m + 1.5, m + 2.2));
        assert_eq!(v.contrast, 0.0, "{v:?}");
        let v = solve_auto_tone(T, &levels(m - 8.0, m - 1.0, m, m + 2.0, m + 4.0));
        assert_eq!(v.contrast, 0.0, "{v:?}");
    }

    #[test]
    fn the_endpoints_move_only_when_they_are_near_the_targets() {
        let base = at_targets(T);
        let with_white = |d: f32| AutoToneStats {
            white_log2: base.white_log2 + d,
            ..base
        };
        let with_black = |d: f32| AutoToneStats {
            black_log2: base.black_log2 + d,
            ..base
        };
        // 白の点が目標の少し下: 上げる。離れるほど効きは弱まり、届く範囲（1.25 段）より遠ければ動かさない。
        let near = solve_auto_tone(T, &with_white(-0.3)).whites;
        let far = solve_auto_tone(T, &with_white(-1.1)).whites;
        assert!(near > 0.0 && near <= AUTO_WHITES_UP_LIMIT, "{near}");
        assert!(far >= 0.0 && far < near, "{far} / {near}");
        assert_eq!(solve_auto_tone(T, &with_white(-1.3)).whites, 0.0);
        assert_eq!(solve_auto_tone(T, &with_white(-4.0)).whites, 0.0);
        // 白と白飛びの間は動かさない。
        assert_eq!(solve_auto_tone(T, &with_white(0.3)).whites, 0.0);
        // 黒の点が目標の少し上: 下げる。届く範囲（3 段）より遠ければ動かさない。目標より暗くても上げない。
        let near = solve_auto_tone(T, &with_black(0.6)).blacks;
        assert!((-40.0..0.0).contains(&near), "{near}");
        assert_eq!(solve_auto_tone(T, &with_black(3.2)).blacks, 0.0);
        assert_eq!(solve_auto_tone(T, &with_black(-3.0)).blacks, 0.0);
        assert_eq!(nearness(0.0, 1.0), 1.0);
        assert_eq!(nearness(0.4, 1.0), 1.0);
        assert!((nearness(0.7, 1.0) - 0.5).abs() < 1e-6);
        assert_eq!(nearness(1.0, 1.0), 0.0);
        assert_eq!(nearness(f32::NAN, 1.0), 0.0);
        assert_eq!(nearness(0.5, 0.0), 0.0);
    }

    #[test]
    fn values_stay_in_the_auto_limits_and_are_rounded() {
        let (b, m, w) = (T.black.log2(), T.mid.log2(), T.white.log2());
        let n = f32::NAN;
        for t in [T, D] {
            for s in [
                levels(-16.0, -16.0, -16.0, -16.0, -16.0),
                levels(8.0, 8.0, 8.0, 8.0, 8.0),
                levels(-16.0, -16.0, m, 8.0, 8.0),
                levels(-16.0, m, m, m, 8.0),
                levels(b, m, m, m, w),
                levels(-3.0, -2.5, -2.0, -1.5, -1.0),
                levels(n, n, n, n, n),
                levels(b, n, m, n, w),
                levels(n, -5.0, n, -1.0, n),
            ] {
                let v = solve_auto_tone(t, &s);
                assert!(ranges::EXPOSURE_EV.contains(v.exposure_ev), "{v:?}");
                assert!(
                    (-AUTO_EXPOSURE_DOWN_LIMIT_EV..=AUTO_EXPOSURE_UP_LIMIT_EV)
                        .contains(&v.exposure_ev),
                    "{v:?}"
                );
                for x in [v.contrast, v.highlights, v.shadows, v.whites, v.blacks] {
                    assert!(ranges::SLIDER.contains(x) && x == x.round(), "{v:?}");
                }
                assert!(
                    ((v.exposure_ev * 100.0).round() - v.exposure_ev * 100.0).abs() < 1e-3,
                    "{v:?}"
                );
                assert!((0.0..=20.0).contains(&v.contrast), "{v:?}");
                assert!((-100.0..=0.0).contains(&v.highlights), "{v:?}");
                assert!((0.0..=AUTO_SHADOWS_LIMIT).contains(&v.shadows), "{v:?}");
                assert!(
                    (-AUTO_WHITES_DOWN_LIMIT..=AUTO_WHITES_UP_LIMIT).contains(&v.whites),
                    "{v:?}"
                );
                assert!((-40.0..=0.0).contains(&v.blacks), "{v:?}");
            }
        }
    }

    #[test]
    fn histogram_percentiles_interpolate_and_clamp() {
        let mut h = LuminanceHistogram::new();
        assert_eq!(h.percentile(0.5), None);
        // 1 段ごとに 1 つ（−3〜0 段）。
        for l in [-3.0, -2.0, -1.0, 0.0] {
            h.add_log2(l);
        }
        assert_eq!(h.total(), 4);
        let p = h.percentile(0.5).unwrap();
        assert!(
            (p - -2.0).abs() <= 1.0 / HIST_BINS_PER_EV as f32 + 1e-6,
            "{p}"
        );
        let lo = h.percentile(0.0).unwrap();
        assert!(
            (lo - -3.0).abs() <= 1.0 / HIST_BINS_PER_EV as f32 + 1e-6,
            "{lo}"
        );
        let hi = h.percentile(1.0).unwrap();
        assert!(
            (hi - 0.0).abs() <= 1.0 / HIST_BINS_PER_EV as f32 + 1e-6,
            "{hi}"
        );
        // 範囲の外・NaN は端の区間に入る。
        let mut h = LuminanceHistogram::new();
        h.add_log2(-100.0);
        h.add_log2(100.0);
        h.add_log2(f32::NAN);
        h.add([0.0, 0.0, 0.0]);
        assert_eq!(h.total(), 4);
        assert!(h.percentile(0.0).unwrap() <= HIST_MIN + 1.0 / HIST_BINS_PER_EV as f32);
        assert!(h.percentile(1.0).unwrap() >= HIST_MAX - 1.0 / HIST_BINS_PER_EV as f32);
        // 画素の輝度は log2 で数える。
        let mut h = LuminanceHistogram::new();
        h.add([0.25, 0.25, 0.25]);
        let p = h.percentile(0.5).unwrap();
        assert!(
            (p - -2.0).abs() <= 1.0 / HIST_BINS_PER_EV as f32 + 1e-6,
            "{p}"
        );
    }

    #[test]
    fn apply_replaces_only_the_six_values() {
        let mut s = DevelopSettings::default();
        s.presence.clarity = 30.0;
        let v = AutoToneValues {
            exposure_ev: 0.5,
            contrast: 10.0,
            highlights: -40.0,
            shadows: 30.0,
            whites: 5.0,
            blacks: -15.0,
        };
        v.apply(&mut s);
        assert_eq!(s.exposure_ev, 0.5);
        assert_eq!(s.contrast, 10.0);
        assert_eq!(
            (
                s.tone.highlights,
                s.tone.shadows,
                s.tone.whites,
                s.tone.blacks
            ),
            (-40.0, 30.0, 5.0, -15.0)
        );
        assert_eq!(s.presence.clarity, 30.0);
    }
}
