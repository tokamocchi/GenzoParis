// 現像のパネルの「ポイントカラー」（DEV-36）・「キャリブレーション」（DEV-37）と、レンズ補正の節の中の
// 「フリンジ軽減」（DEV-35）。
//
// - ポイントカラー: スポイトでプレビューの色をクリックして見本を足す（色域のマスクと同じスポイト）。選んだ見本の
//   色相・彩度・輝度の移動と、効く色相・彩度の広さを変える。見本は MAX_POINT_COLORS つまで。
// - キャリブレーション: シャドウの色かぶり補正と、赤・緑・青の原色の色相・彩度。
// - フリンジ軽減: 紫・緑それぞれの量と、色相の範囲。
// - どれも処理バージョン 1 の写真では使われないので、更新を勧めて編集はできなくする（リセット・削除はできる）。

import { type ReactNode, useState } from "react";

import type { DevelopSettings } from "../api/types";
import { MAX_POINT_COLORS, RANGES } from "../api/types";
import { Section } from "../components/Section";
import { Slider } from "../components/Slider";
import { applySettings, developStore, endDrag } from "../state/develop";
import {
  CALIBRATION_SLIDERS,
  DEFRINGE_SLIDERS,
  POINT_DEFAULT_RANGE,
  calibrationIsNeutral,
  calibrationOf,
  canAddPointColor,
  clearPointColors,
  defringeOf,
  needsUpgrade,
  pointColorCss,
  pointColorIsNeutral,
  pointColorsOf,
  removePointColor,
  resetCalibration,
  withCalibration,
  withDefringe,
  withPointColor,
} from "./colorExtrasLogic";
import { fullColor } from "./colorLogic";
import { formatSigned, parseNumber, sameShown } from "./scales";
import { startPointColorPick, useDevelopView } from "./viewState";

/** 設定を変えて送る（写真を開いていなければ・変わらなければ何もしない）。 */
function update(fn: (s: DevelopSettings) => DevelopSettings | null, dragging: boolean): void {
  const d = developStore.get();
  if (!d.state || !d.settings) return;
  const next = fn(d.settings);
  if (next === null || next === d.settings) return;
  applySettings(next, dragging);
}

const signed0 = (v: number) => formatSigned(v, 0);
const int0 = (v: number) => String(Math.round(v));
const deg0 = (v: number) => `${Math.round(v)}°`;

// ---------------------------------------------------------------------------
// ポイントカラー
// ---------------------------------------------------------------------------

type PointShiftKey = "hue_shift" | "saturation_shift" | "luminance_shift";
type PointRangeKey = "hue_range" | "chroma_range";

const POINT_SHIFTS: { key: PointShiftKey; label: string; title: string }[] = [
  { key: "hue_shift", label: "色相", title: "見本の色の近くの色相を動かします" },
  { key: "saturation_shift", label: "彩度", title: "見本の色の近くの彩度を変えます" },
  { key: "luminance_shift", label: "輝度", title: "見本の色の近くの明るさを変えます" },
];

const POINT_RANGES: { key: PointRangeKey; label: string; title: string }[] = [
  { key: "hue_range", label: "色相の範囲", title: "見本の色相からどこまで離れた色に効かせるか（大きいほど広い）" },
  { key: "chroma_range", label: "彩度の範囲", title: "見本の彩度からどこまで離れた色に効かせるか（大きいほど広い）" },
];

export function PointColorSection(props: { settings: DevelopSettings; disabled: boolean; upgradeNote: ReactNode }) {
  const { settings, disabled } = props;
  const picking = useDevelopView((v) => v.tool === "mask_color" && v.pickTarget?.kind === "point_color");
  // 選んでいる見本（null は最後の見本: スポイトで足した直後の見本を選ぶ）。
  const [selected, setSelected] = useState<number | null>(null);
  const list = pointColorsOf(settings);
  const upgrade = needsUpgrade(settings);
  const editable = !disabled && !upgrade;
  const bw = fullColor(settings.color).black_white.enabled;
  const index = list.length === 0 ? null : selected === null || selected >= list.length ? list.length - 1 : selected;
  const point = index === null ? null : list[index];
  return (
    <Section id="develop.point_color" title="ポイントカラー" defaultOpen={false}>
      {upgrade && !disabled && props.upgradeNote}
      {bw && editable && <div className="dp-note">白黒のときは、ポイントカラーは使われません（値は保ちます）。</div>}
      <div className="dp-row dp-wrap" aria-label="ポイントカラーの見本">
        {list.map((p, k) => (
          <span key={k} className="dp-swatch-item">
            <button
              type="button"
              className={`dp-swatch-btn${k === index ? " active" : ""}`}
              aria-label={`見本 ${k + 1}`}
              aria-pressed={k === index}
              title={`見本 ${k + 1}${pointColorIsNeutral(p) ? "" : "（調整あり）"}`}
              onClick={() => setSelected(k)}
            >
              <span className="dp-swatch" style={{ background: pointColorCss(p) }} />
            </button>
          </span>
        ))}
        <button
          type="button"
          className={`btn small${picking ? " active" : ""}`}
          disabled={!editable || !canAddPointColor(settings)}
          title={`スポイトでプレビューの色をクリックして見本を足します（${MAX_POINT_COLORS} つまで）`}
          onClick={() => {
            setSelected(null);
            startPointColorPick();
          }}
        >
          見本を足す
        </button>
      </div>
      {point === null || index === null ? (
        <div className="dp-note">動かしたい色をスポイトで選ぶと、その色の近くだけの色相・彩度・輝度を変えられます。</div>
      ) : (
        <>
          <div className="dp-sub">{`見本 ${index + 1} の調整`}</div>
          {POINT_SHIFTS.map((d) => (
            <Slider
              key={d.key}
              label={d.label}
              value={point[d.key]}
              min={RANGES.slider.min}
              max={RANGES.slider.max}
              step={1}
              defaultValue={0}
              format={signed0}
              parse={parseNumber}
              disabled={!editable}
              swatch={d.key === "hue_shift" ? pointColorCss(point, point.hue_shift * 0.6) : undefined}
              title={d.title}
              onChange={(v, dragging) =>
                update((s) => {
                  const cur = pointColorsOf(s)[index];
                  if (!cur || sameShown(signed0, v, cur[d.key])) return null;
                  return withPointColor(s, index, { [d.key]: Math.round(v) });
                }, dragging)
              }
              onCommit={endDrag}
            />
          ))}
          <div className="dp-sub">範囲</div>
          {POINT_RANGES.map((d) => (
            <Slider
              key={d.key}
              label={d.label}
              value={point[d.key]}
              min={0}
              max={100}
              step={1}
              defaultValue={POINT_DEFAULT_RANGE}
              format={int0}
              parse={parseNumber}
              disabled={!editable}
              title={d.title}
              onChange={(v, dragging) =>
                update((s) => {
                  const cur = pointColorsOf(s)[index];
                  if (!cur || sameShown(int0, v, cur[d.key])) return null;
                  return withPointColor(s, index, { [d.key]: Math.round(v) });
                }, dragging)
              }
              onCommit={endDrag}
            />
          ))}
          <div className="dp-row">
            <span className="grow" />
            <button
              type="button"
              className="btn small"
              disabled={disabled}
              title="この見本を除く"
              onClick={() => {
                update((s) => removePointColor(s, index), false);
                setSelected(null);
              }}
            >
              見本を削除
            </button>
            <button
              type="button"
              className="btn small"
              disabled={disabled}
              title="ポイントカラーの見本をすべて除く"
              onClick={() => update((s) => clearPointColors(s), false)}
            >
              すべて削除
            </button>
          </div>
        </>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// キャリブレーション
// ---------------------------------------------------------------------------

export function CalibrationSection(props: { settings: DevelopSettings; disabled: boolean; upgradeNote: ReactNode }) {
  const { settings, disabled } = props;
  const cal = calibrationOf(settings);
  const upgrade = needsUpgrade(settings);
  const editable = !disabled && !upgrade;
  let group = "";
  return (
    <Section id="develop.calibration" title="キャリブレーション" defaultOpen={false}>
      {upgrade && !disabled && props.upgradeNote}
      {CALIBRATION_SLIDERS.map((d) => {
        const head = d.group !== group ? <div className="dp-sub">{d.group}</div> : null;
        group = d.group;
        return (
          <div key={d.key}>
            {head}
            <Slider
              label={d.label}
              value={cal[d.key]}
              min={RANGES.slider.min}
              max={RANGES.slider.max}
              step={1}
              defaultValue={0}
              format={signed0}
              parse={parseNumber}
              disabled={!editable}
              swatch={d.swatch}
              title={d.title}
              onChange={(v, dragging) =>
                update(
                  (s) =>
                    sameShown(signed0, v, calibrationOf(s)[d.key]) ? null : withCalibration(s, { [d.key]: Math.round(v) }),
                  dragging,
                )
              }
              onCommit={endDrag}
            />
          </div>
        );
      })}
      <div className="dp-row">
        <span className="grow" />
        <button
          type="button"
          className="btn small"
          disabled={disabled || calibrationIsNeutral(cal)}
          title="キャリブレーションを元に戻す（何もしない）"
          onClick={() => update((s) => resetCalibration(s), false)}
        >
          リセット
        </button>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// フリンジ軽減（レンズ補正の節の中）
// ---------------------------------------------------------------------------

/** フリンジ軽減の行。`enabled` はレンズ補正の節を使えるとき（処理バージョン 2 以上で、写真を開いている）。 */
export function DefringeRows(props: { settings: DevelopSettings; enabled: boolean }) {
  const d = defringeOf(props.settings);
  return (
    <>
      <div className="dp-sub">フリンジ軽減</div>
      {DEFRINGE_SLIDERS.map((def) => {
        const format = def.max === 360 ? deg0 : int0;
        const amountKey = def.key.startsWith("purple") ? "purple_amount" : "green_amount";
        // 色相の範囲は、量が 0 の間は効かないので操作できなくする。
        const usable = props.enabled && (def.key === amountKey || d[amountKey] > 0);
        return (
          <Slider
            key={def.key}
            label={def.label}
            value={d[def.key]}
            min={0}
            max={def.max}
            step={1}
            defaultValue={DEFRINGE_DEFAULTS[def.key]}
            format={format}
            parse={parseNumber}
            disabled={!usable}
            title={def.title}
            onChange={(v, dragging) =>
              update(
                (s) => (sameShown(format, v, defringeOf(s)[def.key]) ? null : withDefringe(s, def.key, Math.round(v))),
                dragging,
              )
            }
            onCommit={endDrag}
          />
        );
      })}
    </>
  );
}

/** フリンジ軽減の既定値（genzo-model の Defringe::default。ダブルクリックで戻す値）。 */
const DEFRINGE_DEFAULTS = {
  purple_amount: 0,
  purple_hue_min: 250,
  purple_hue_max: 320,
  green_amount: 0,
  green_hue_min: 90,
  green_hue_max: 170,
} as const;
