// 自動同期（DEV-39）の、画面に依らない計算: 変わった項目のグループを求める。
//
// 項目とグループの対応は genzo-api の SettingGroups::merge と同じ（処理バージョンと外部データは写さない）。

import type { DevelopSettings, SettingGroups } from "../api/types";

type GroupKey = keyof SettingGroups;

/** グループごとの、設定の中の値（比べるためにまとめたもの）。 */
const GROUP_VALUES: Record<GroupKey, (s: DevelopSettings) => unknown> = {
  white_balance: (s) => s.white_balance,
  basic_tone: (s) => [s.exposure_ev, s.contrast, s.tone, s.highlight_recovery],
  presence: (s) => s.presence,
  tone_curve: (s) => s.tone_curve,
  color: (s) => [s.color, s.point_colors ?? []],
  geometry: (s) => s.geometry,
  lens: (s) => s.lens,
  transform: (s) => s.transform,
  detail: (s) => s.detail,
  effects: (s) => s.effects,
  profile: (s) => s.profile,
  masks: (s) => s.masks,
  retouch: (s) => s.retouch ?? [],
};

export const GROUP_KEYS = Object.keys(GROUP_VALUES) as GroupKey[];

/** どの項目も写さない選択。 */
export function noGroups(): Required<SettingGroups> {
  return Object.fromEntries(GROUP_KEYS.map((k) => [k, false])) as Required<SettingGroups>;
}

/**
 * `before` から `after` で値が変わったグループ（変わったものだけ true）。何も変わっていなければ null。
 * 値は JSON にして比べる（設定は数値・文字列・配列・オブジェクトだけ。キーの順は同じ作り方なら同じ）。
 */
export function changedGroups(before: DevelopSettings, after: DevelopSettings): Required<SettingGroups> | null {
  const out = noGroups();
  let any = false;
  for (const k of GROUP_KEYS) {
    if (JSON.stringify(GROUP_VALUES[k](before)) !== JSON.stringify(GROUP_VALUES[k](after))) {
      out[k] = true;
      any = true;
    }
  }
  return any ? out : null;
}

/** 2 つの選択の和（続けて変えた項目をまとめて送る）。 */
export function unionGroups(a: Required<SettingGroups> | null, b: Required<SettingGroups> | null): Required<SettingGroups> | null {
  if (a === null) return b;
  if (b === null) return a;
  const out = noGroups();
  for (const k of GROUP_KEYS) out[k] = a[k] || b[k];
  return out;
}
