// グリッドの上の絞り込み（LIB-07）と並べ替え（LIB-08）。
//
// - 条件は appStore.filter（actions.setFilter・replaceFilter で変え、変えるたびに検索し直す）。
// - テキストは、IME の変換中は検索しない。変換の確定（compositionend）・入力から 300 ms 後・Enter で反映する。
// - 撮影日は、カタログの既定のタイムゾーン（CoreSettings の default_utc_offset_minutes）の日付とみなし、
//   UTC の境界にする（開始日はその日の 0 時を含む、終了日は翌日の 0 時を含まない。filterLogic.ts の冒頭）。
// - カメラ・レンズ・動画のコーデックの候補は core.facets()。カタログが変わったら読み直す。読めなければ
//   候補なしで動く（コーデックの欄は候補があるときだけ出す）。
// - 並び: 左によく使う条件（テキスト・評価・フラグ・種類（写真・動画）・ラベル・カメラ・レンズ）と「詳しい条件」、
//   右端に並べ替え。撮影日は「詳しい条件」の中に置く（帯が長くなりすぎないように）。条件があるときだけ「条件を解除」を出す。「詳しい条件」は閉じると中の欄が外れるので、撮影日・
//   数値の欄は、反映を待っている入力を外されるときに反映する（閉じても入力を捨てない）。
// - 長辺の画素数・動画の長さ・フレームレートの範囲（VID-03）は「詳しい条件」の中に置く（入力は全角の数字も
//   読む。フォーカスを外したとき・Enter・入力から 600 ms 後に反映する）。マスターだけ（仮想コピーを除く。LIB-13）と
//   スタックをすべて展開して表示（LIB-12。保存した折りたたみの状態は変えない）・見つからない写真だけ（FILE-04）も
//   同じ場所に置く。位置情報の有無（LIB-18。使う位置のある写真・ない写真）も同じ場所に置く。
// - キーワードでの絞り込み（LIB-09。左のパネルのキーワードの名前で選ぶ）と、表示中のコレクション
//   （LIB-10・LIB-11）は、名前の札（×で外す）で示す（OrganizeChips）。地図の範囲（LIB-18。地図の表示の
//   「地図の範囲で絞り込む」で入れる）も札で示す。

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import * as core from "../api/core";
import type {
  AssetKind,
  CollectionInfo,
  Facets,
  FacetValue,
  KeywordInfo,
  SearchFilter,
  SearchSort,
  SortKey,
} from "../api/types";
import { Icon } from "../components/Icon";
import { type MenuAt, PopupMenu } from "../components/Menu";
import { comboLabel, isTyping } from "../keyboard";
import { COLOR_LABEL_NAMES } from "../format";
import { actions, appStore, useApp } from "../state/app";
import {
  activeConditionCount,
  choiceToList,
  clearConditions,
  EMPTY_FACETS,
  facetOptions,
  FLAG_OPTIONS,
  type FlagOption,
  flagOption,
  flagsFor,
  flipDirection,
  formatRangeValue,
  formatUtcOffset,
  isDateRangeReversed,
  isNumericRangeReversed,
  KIND_OPTIONS,
  LABEL_CHOICES,
  LOCATION_OPTIONS,
  type LocationOption,
  localDateToUtc,
  locationOption,
  locationPatch,
  moreConditionCount,
  MULTIPLE,
  normalizeText,
  NUMERIC_RANGES,
  type NumericRange,
  parseRangeInput,
  RATING_OPTIONS,
  ratingOption,
  ratingPatch,
  singleChoice,
  sortOptions,
  sortDirectionLabel,
  toggleLabel,
  utcToLocalDate,
} from "./filterLogic";
import { COLLECTION_KIND_LABEL, collectionPathText } from "./collectionLogic";
import { isMissingOnly, missingOnlyPatch } from "./fileOpsLogic";
import { keywordPath, keywordPathText } from "./keywordLogic";
import { describeBounds } from "./mapViewLogic";
import "./library.css";

/** テキストの入力から検索までの時間（ms）。 */
const TEXT_DELAY_MS = 300;

/** テキストの検索欄の id（Ctrl / ⌘ + F で移る。focusSearchInput）。 */
const SEARCH_INPUT_ID = "lib-filter-search";

/** テキストの検索欄にフォーカスを移して、中の文字を選ぶ（欄が出ていなければ false）。 */
export function focusSearchInput(): boolean {
  const el = typeof document === "undefined" ? null : document.getElementById(SEARCH_INPUT_ID);
  if (!(el instanceof HTMLInputElement)) return false;
  el.focus();
  el.select();
  return true;
}
/** 日付の入力から検索までの時間（ms。年の数字を打っている途中で検索しないように。仮置き）。 */
const DATE_DELAY_MS = 600;
/** 数値（長辺の画素数・動画の長さ・fps）の入力から検索までの時間（ms。仮置き）。 */
const NUMBER_DELAY_MS = 600;
/** 評価などの変更（detailsVersion）の後に、カメラ・レンズの候補を読み直すまでの時間（ms。仮置き）。 */
const FACETS_DELAY_MS = 1000;

export function FilterBar() {
  const filter = useApp((s) => s.filter);
  const sort = useApp((s) => s.sort);
  const offset = useApp((s) => s.catalog?.core_settings.default_utc_offset_minutes ?? 0);
  const { facets, failed } = useFacets();
  const active = activeConditionCount(filter);

  const rating = ratingOption(filter);
  const flag = flagOption(filter.flags) ?? "other";
  // 帯の空いている所の右クリック（条件の解除・検索欄へ）。入力欄の上では OS のメニューを出す。
  const [menuAt, setMenuAt] = useState<MenuAt | null>(null);

  return (
    <div
      className="lib-filterbar"
      role="search"
      aria-label="絞り込みと並べ替え"
      onContextMenu={(e) => {
        if (e.defaultPrevented || isTyping(e.target)) return;
        e.preventDefault();
        setMenuAt({ x: e.clientX, y: e.clientY });
      }}
    >
      {menuAt && (
        <PopupMenu
          at={menuAt}
          label="絞り込み"
          onClose={() => setMenuAt(null)}
          items={[
            {
              label: active > 0 ? `条件を解除（${active} 個）` : "条件を解除",
              disabled: active === 0,
              onSelect: () => actions.replaceFilter(clearConditions(appStore.get().filter)),
            },
            { label: "検索欄へ移る", hint: comboLabel("mod+f"), onSelect: () => void focusSearchInput() },
          ]}
        />
      )}
      <div className="lib-filter-main">
        <TextSearch value={filter.text ?? null} />

        <select
          value={rating}
          aria-label="評価"
          onChange={(e) => actions.setFilter(ratingPatch(Number(e.target.value)))}
        >
          {rating === -1 && (
            <option value={-1} disabled>
              評価: その他の条件
            </option>
          )}
          {RATING_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>

        <select
          value={flag}
          aria-label="フラグ"
          onChange={(e) => actions.setFilter({ flags: flagsFor(e.target.value as FlagOption) })}
        >
          {flag === "other" && (
            <option value="other" disabled>
              フラグ: その他の条件
            </option>
          )}
          {FLAG_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>

        {/* 種類（写真だけ・動画だけ）。 */}
        <select
          value={filter.kind ?? ""}
          aria-label="種類"
          onChange={(e) => actions.setFilter({ kind: e.target.value === "" ? null : (e.target.value as AssetKind) })}
        >
          {KIND_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>

        <span className="lib-labels" role="group" aria-label="カラーラベル（複数選べる）">
          {LABEL_CHOICES.map((l) => {
            const on = filter.color_labels?.includes(l) ?? false;
            const name = l ? `ラベル: ${COLOR_LABEL_NAMES[l]}` : "ラベルなし";
            return (
              <button
                key={l ?? "none"}
                type="button"
                className={`lib-label-btn${on ? " on" : ""}`}
                aria-pressed={on}
                aria-label={name}
                title={name}
                onClick={() => actions.setFilter({ color_labels: toggleLabel(filter.color_labels, l) })}
              >
                <span className={`label-dot ${l ?? "none"}`} />
              </button>
            );
          })}
        </span>

        <FacetSelect
          label="カメラ"
          values={facets.cameras}
          selected={filter.cameras}
          failed={failed}
          onChange={(v) => actions.setFilter({ cameras: v })}
        />
        <FacetSelect
          label="レンズ"
          values={facets.lenses}
          selected={filter.lenses}
          failed={failed}
          onChange={(v) => actions.setFilter({ lenses: v })}
        />

        {(facets.codecs.length > 0 || (filter.codecs?.length ?? 0) > 0) && (
          <FacetSelect
            label="コーデック"
            title="動画のコーデック（指定すると写真は除く。VID-03）"
            values={facets.codecs}
            selected={filter.codecs}
            failed={failed}
            onChange={(v) => actions.setFilter({ codecs: v })}
          />
        )}

        <MoreConditions filter={filter} offset={offset} />

        <OrganizeChips filter={filter} />

        {filter.location_bounds && (
          <span className="lib-chip" title={`地図の範囲: ${describeBounds(filter.location_bounds)}（地図の表示で地図を動かすと変わる）`}>
            地図の範囲
            <button
              type="button"
              aria-label="地図の範囲での絞り込みをやめる"
              onClick={() => actions.setFilter({ location_bounds: null })}
            >
              <Icon name="close" size={12} />
            </button>
          </span>
        )}

        {active > 0 && (
          <button
            type="button"
            className="btn ghost small lib-filter-clear"
            onClick={() => actions.replaceFilter(clearConditions(filter))}
            title={`絞り込みの条件をすべて解除する（有効な条件: ${active} 個。フォルダ・コレクションの選択は残す）`}
          >
            <Icon name="close" size={12} />
            条件を解除
            <span className="lib-filter-count">{active}</span>
          </button>
        )}
      </div>

      <div className="lib-filter-side">
        <SortControl sort={sort} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// キーワード・コレクション（LIB-09〜11）
// ---------------------------------------------------------------------------

/** 絞り込みのキーワードと表示中のコレクションの札（名前は一覧を読んで出す。× で外す）。 */
function OrganizeChips({ filter }: { filter: SearchFilter }) {
  const organizeVersion = useApp((s) => s.organizeVersion);
  const kws = filter.keywords ?? [];
  const col = filter.collection_id ?? null;
  const [names, setNames] = useState<{ keywords: KeywordInfo[]; collections: CollectionInfo[] } | null>(null);
  const need = kws.length > 0 || col !== null;
  useEffect(() => {
    if (!need) return;
    let alive = true;
    Promise.all([core.keywordTree(), core.collections(false)])
      .then(([keywords, collections]) => alive && setNames({ keywords, collections }))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [need, organizeVersion]);
  if (!need) return null;
  const c = col !== null ? names?.collections.find((x) => x.collection_id === col) : undefined;
  return (
    <span className="lib-organize-chips">
      {col !== null && (
        <span className="lib-chip" title={c ? `${COLLECTION_KIND_LABEL[c.kind]}: ${collectionPathText(names?.collections ?? [], col)}` : undefined}>
          {c ? c.name : `コレクション ${col}`}
          <button type="button" aria-label="コレクションの表示をやめる" title="すべての写真を表示" onClick={() => actions.showAll()}>
            <Icon name="close" size={12} />
          </button>
        </span>
      )}
      {kws.map((k) => {
        const path = names ? keywordPathText(keywordPath(names.keywords, k)) : "";
        return (
          <span key={k} className="lib-chip" title={`キーワード: ${path}（下の階層を含む）`}>
            キーワード: {path || k}
            <button
              type="button"
              aria-label="このキーワードでの絞り込みをやめる"
              onClick={() => actions.setFilter({ keywords: kws.filter((x) => x !== k) })}
            >
              <Icon name="close" size={12} />
            </button>
          </span>
        );
      })}
    </span>
  );
}

// ---------------------------------------------------------------------------
// テキスト
// ---------------------------------------------------------------------------

function TextSearch({ value }: { value: string | null }) {
  const [text, setText] = useState(value ?? "");
  const composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const commit = (s: string) => {
    cancel();
    const t = normalizeText(s);
    if (t !== (appStore.get().filter.text ?? null)) actions.setFilter({ text: t });
  };
  const schedule = (s: string) => {
    cancel();
    timer.current = setTimeout(() => commit(s), TEXT_DELAY_MS);
  };

  // 外から変わったとき（条件の解除など）は、入力欄を合わせる。
  useEffect(() => {
    setText((cur) => (normalizeText(cur) === value ? cur : (value ?? "")));
  }, [value]);
  useEffect(() => cancel, []);

  return (
    <input
      type="search"
      id={SEARCH_INPUT_ID}
      className="lib-filter-search"
      placeholder="ファイル名・キャプション"
      title={`ファイル名・キャプションで探す（${comboLabel("mod+f")} でここへ移る。Esc で消す）`}
      aria-label="テキストで検索（ファイル名・キャプション）"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        if (!composing.current && !(e.nativeEvent as InputEvent).isComposing) schedule(e.target.value);
      }}
      onCompositionStart={() => {
        composing.current = true;
        cancel();
      }}
      onCompositionEnd={(e) => {
        composing.current = false;
        schedule(e.currentTarget.value);
      }}
      onKeyDown={(e) => {
        // IME の変換を確定する Enter（変換中・keyCode 229）では検索しない。
        if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") commit(e.currentTarget.value);
        else if (e.key === "Escape") {
          setText("");
          commit("");
        }
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// カメラ・レンズ
// ---------------------------------------------------------------------------

/**
 * 絞り込みの候補（取り込み・削除の後はすぐに、評価などの変更の後は落ち着いてから読み直す。取り込み中は
 * state/app.ts が合図（foldersVersion）を IMPORT_REFRESH_MS に 1 回にまとめる）。
 */
function useFacets(): { facets: Facets; failed: boolean } {
  const foldersVersion = useApp((s) => s.foldersVersion);
  const detailsVersion = useApp((s) => s.detailsVersion);
  const [state, setState] = useState<{ facets: Facets; failed: boolean }>({ facets: EMPTY_FACETS, failed: false });
  const lastFolders = useRef<number | null>(null);
  useEffect(() => {
    const immediate = lastFolders.current !== foldersVersion;
    let alive = true;
    const t = setTimeout(
      () => {
        // 要求を始めたときに覚える（取り消した実行では覚えない）。
        lastFolders.current = foldersVersion;
        core
          .facets()
          .then((facets) => {
            if (alive) setState({ facets, failed: false });
          })
          .catch((e: unknown) => {
            // 候補がなくても絞り込みは使える（前に読めた候補は残す）。
            if (alive) setState((prev) => ({ facets: prev.facets, failed: true }));
            console.warn("絞り込みの候補を読めません", e);
          });
      },
      immediate ? 0 : FACETS_DELAY_MS,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [foldersVersion, detailsVersion]);
  return state;
}

function FacetSelect(props: {
  label: string;
  title?: string;
  values: FacetValue[];
  selected: string[] | null | undefined;
  failed: boolean;
  onChange: (v: string[] | null) => void;
}) {
  const options = facetOptions(props.values, props.selected);
  const value = singleChoice(props.selected);
  const empty = options.length === 0 && value === "";
  return (
    <select
      value={value}
      aria-label={props.label}
      disabled={empty}
      title={
        empty ? (props.failed ? `${props.label}の候補を読めません` : `${props.label}の候補がありません`) : props.title
      }
      onChange={(e) => props.onChange(choiceToList(e.target.value))}
    >
      <option value="">{props.label}: すべて</option>
      {value === MULTIPLE && (
        <option value={MULTIPLE} disabled>
          {props.label}: 複数
        </option>
      )}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.count > 0 ? `${o.value}（${o.count.toLocaleString("ja-JP")}）` : o.value}
        </option>
      ))}
    </select>
  );
}

// ---------------------------------------------------------------------------
// 詳しい条件（長辺の画素数・動画の長さ・フレームレート。VID-03）
// ---------------------------------------------------------------------------

function MoreConditions({ filter, offset }: { filter: SearchFilter; offset: number }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const panelId = useId();
  const count = moreConditionCount(filter);
  const popRef = useRef<HTMLDivElement>(null);
  // パネルの左端の位置（ボタンの左端から。null は CSS のまま＝ボタンの右端にそろえて左へ広げる）。
  // 帯（真ん中の列）の幅でボタンが左寄りに折り返すと、左へ広げたパネルが左のパネルや窓の外にはみ出すので、
  // 開いたときに描く前に測って、帯の中（入らなければ窓の中）に収まるようにずらす。開いている間に窓の大きさや
  // 帯の幅が変わったとき（ボタンが折り返して動く）も測り直す。
  const [popLeft, setPopLeft] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!ref.current || !popRef.current) return;
      const btn = ref.current.getBoundingClientRect();
      const bar = ref.current.closest(".lib-filterbar")?.getBoundingClientRect();
      const width = popRef.current.offsetWidth;
      const margin = 8;
      const minLeft = Math.max(bar?.left ?? 0, margin);
      const maxRight = Math.min(bar?.right ?? window.innerWidth, window.innerWidth - margin);
      let left = btn.right - width; // ボタンの右端にそろえたときの左端
      if (left >= minLeft) {
        setPopLeft(null);
        return;
      }
      left = minLeft;
      // 帯の右からもはみ出すなら、窓の右端を超えない範囲で左へ戻す（窓の左端より左へは出さない）。
      if (left + width > maxRight) left = Math.max(Math.min(left, window.innerWidth - margin - width), margin);
      setPopLeft(left - btn.left);
    };
    place();
    window.addEventListener("resize", place);
    const barEl = ref.current?.closest(".lib-filterbar");
    const observer = typeof ResizeObserver === "undefined" || !barEl ? null : new ResizeObserver(place);
    if (barEl) observer?.observe(barEl);
    return () => {
      window.removeEventListener("resize", place);
      observer?.disconnect();
    };
  }, [open]);

  // 外を押したら閉じる。
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  return (
    <span
      className="lib-filter-more"
      ref={ref}
      onKeyDown={(e) => {
        // Escape は閉じるだけにする（ルーペから戻るなどの全体のキーに渡さない）。
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className={`btn small${count > 0 ? " active" : ""}`}
        aria-expanded={open}
        aria-controls={panelId}
        title="撮影日・長辺の画素数・動画の長さ・フレームレート・仮想コピー・見つからない写真・位置情報で絞り込む、スタックをすべて展開して表示する"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="filter" />
        詳しい条件{count > 0 ? `（${count}）` : ""}
      </button>
      {open && (
        <div
          id={panelId}
          ref={popRef}
          className="lib-filter-pop popover"
          style={popLeft === null ? undefined : { left: popLeft, right: "auto" }}
          role="group"
          aria-label="詳しい条件"
        >
          <DateRange filter={filter} offset={offset} />
          <div className="lib-filter-sep" role="separator" />
          {NUMERIC_RANGES.map((r) => (
            <NumericRangeRow key={r.id} range={r} filter={filter} />
          ))}
          <label className="lib-filter-check">
            <input
              type="checkbox"
              checked={!!filter.masters_only}
              onChange={(e) => actions.setFilter({ masters_only: e.target.checked })}
            />
            マスターだけ（仮想コピーを除く）
          </label>
          <label className="lib-filter-check">
            <input
              type="checkbox"
              checked={!!filter.expand_stacks}
              onChange={(e) => actions.setFilter({ expand_stacks: e.target.checked })}
            />
            スタックをすべて展開して表示（折りたたみの状態は変えない）
          </label>
          <label className="lib-filter-check" title="元ファイルが見つからない写真（移動・削除された、フォルダの名前が変わったなど）">
            <input
              type="checkbox"
              checked={isMissingOnly(filter)}
              onChange={(e) => actions.setFilter(missingOnlyPatch(e.target.checked))}
            />
            見つからない写真だけ（元ファイルが見つからないもの）
          </label>
          <label className="lib-filter-check" title="カメラが記録した位置か、後から付けた位置（付けた位置を優先）があるか">
            位置情報:
            <select
              value={locationOption(filter)}
              aria-label="位置情報"
              onChange={(e) => actions.setFilter(locationPatch(e.target.value as LocationOption))}
            >
              {LOCATION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <p className="hint">
            下限・上限ともその値を含みます。動画の長さ・フレームレートを指定すると、写真と、その値の分からない動画は
            除きます。長辺の画素数は写真にも動画にも効きます。位置情報は、後から付けた位置があればそれを、なければ
            カメラが記録した位置を見ます。
          </p>
        </div>
      )}
    </span>
  );
}

function NumericRangeRow({ range, filter }: { range: NumericRange; filter: SearchFilter }) {
  const reversed = isNumericRangeReversed(filter, range);
  // 確定の時点の条件と比べる（入力の遅延の間に条件が変わっていてもよいように）。
  const commit = (key: NumericRange["min"] | NumericRange["max"], v: number | null) => {
    if (v !== (appStore.get().filter[key] ?? null)) actions.setFilter({ [key]: v });
  };
  return (
    <div
      className={`lib-filter-range${reversed ? " reversed" : ""}`}
      title={reversed ? "下限が上限より大きいため、該当する写真はありません" : undefined}
    >
      <span className="label">{range.label}</span>
      <NumberInput
        value={filter[range.min] ?? null}
        range={range}
        label={`${range.label}の下限（${range.unit}）`}
        placeholder="下限"
        onCommit={(v) => commit(range.min, v)}
      />
      <span className="label">〜</span>
      <NumberInput
        value={filter[range.max] ?? null}
        range={range}
        label={`${range.label}の上限（${range.unit}）`}
        placeholder="上限"
        onCommit={(v) => commit(range.max, v)}
      />
      <span className="label">{range.unit}</span>
    </div>
  );
}

/**
 * 数値の入力欄（全角の数字も読む。IME の変換中は反映しない）。読めない値では条件を変えず、欄に印を付ける。
 * 欄が消えるとき（「詳しい条件」を閉じたとき）も、編集中の値を反映する。
 */
function NumberInput(props: {
  value: number | null;
  range: NumericRange;
  label: string;
  placeholder: string;
  onCommit: (v: number | null) => void;
}) {
  const { integer, limit } = props.range;
  const [text, setText] = useState(() => formatRangeValue(props.value));
  const [invalid, setInvalid] = useState(false);
  const dirty = useRef(false);
  const composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef({ text, onCommit: props.onCommit });
  latest.current = { text, onCommit: props.onCommit };

  // 外から変わったとき（条件の解除など）は、編集していなければ合わせる。
  useEffect(() => {
    if (dirty.current) return;
    setText(formatRangeValue(props.value));
    setInvalid(false);
  }, [props.value]);

  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  /** 入力を反映する（`unmounting` のときは表示を変えない）。 */
  const flush = (unmounting = false) => {
    cancel();
    if (!dirty.current) return;
    dirty.current = false;
    const p = parseRangeInput(latest.current.text, integer, limit);
    if (!p.ok) {
      if (!unmounting) setInvalid(true);
      return;
    }
    latest.current.onCommit(p.value);
    if (!unmounting) {
      setInvalid(false);
      // 表示を整える（"３８４０" → "3840"）。
      setText(formatRangeValue(p.value));
    }
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => flushRef.current(true), []);

  return (
    <input
      type="text"
      inputMode={integer ? "numeric" : "decimal"}
      className={`lib-filter-number${invalid ? " invalid" : ""}`}
      value={text}
      placeholder={props.placeholder}
      aria-label={props.label}
      aria-invalid={invalid || undefined}
      title={invalid ? (integer ? "0 以上の整数を入力してください" : "0 以上の数を入力してください") : props.label}
      onChange={(e) => {
        dirty.current = true;
        setText(e.target.value);
        cancel();
        if (!composing.current && !(e.nativeEvent as InputEvent).isComposing) {
          timer.current = setTimeout(() => flushRef.current(), NUMBER_DELAY_MS);
        }
      }}
      onCompositionStart={() => {
        composing.current = true;
        cancel();
      }}
      onCompositionEnd={() => {
        composing.current = false;
        cancel();
        timer.current = setTimeout(() => flushRef.current(), NUMBER_DELAY_MS);
      }}
      onBlur={() => flush()}
      onKeyDown={(e) => {
        // IME の変換を確定する Enter では反映しない。
        if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") flush();
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// 撮影日
// ---------------------------------------------------------------------------

function DateRange({ filter, offset }: { filter: SearchFilter; offset: number }) {
  const from = utcToLocalDate(filter.captured_from, offset, false);
  const to = utcToLocalDate(filter.captured_until, offset, true);
  const reversed = isDateRangeReversed(from, to);
  const tz = formatUtcOffset(offset);
  // 確定の時点の条件と比べる（入力の遅延の間に条件が変わっていてもよいように）。
  const commit = (key: "captured_from" | "captured_until", date: string) => {
    const v = localDateToUtc(date, offset, key === "captured_until");
    if (v !== (appStore.get().filter[key] ?? null)) actions.setFilter({ [key]: v });
  };
  return (
    <span
      className={`lib-filter-range lib-filter-dates${reversed ? " reversed" : ""}`}
      title={`撮影日（既定のタイムゾーン ${tz} の日付。終了日はその日の終わりまでを含む）${
        reversed ? "\n開始日が終了日より後のため、該当する写真はありません" : ""
      }`}
    >
      <span className="label">撮影日</span>
      <DateInput value={from} label="撮影日の開始" onCommit={(d) => commit("captured_from", d)} />
      <span className="label">〜</span>
      <DateInput value={to} label="撮影日の終了（その日を含む）" onCommit={(d) => commit("captured_until", d)} />
    </span>
  );
}

/**
 * 日付の入力欄。年月日を打っている途中（validity.badInput）の値で条件を消さないよう、値を React で
 * 持たずに（非制御）、条件が外から変わったときだけ書き換える。
 */
function DateInput(props: { value: string; label: string; onCommit: (date: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitRef = useRef(props.onCommit);
  commitRef.current = props.onCommit;

  useEffect(() => {
    const el = ref.current;
    if (!el || el.value === props.value) return;
    if (document.activeElement === el && el.validity.badInput) return;
    el.value = props.value;
  }, [props.value]);
  // 入力してから反映するまでの間の値（外されるときは入力欄をもう読めないので、ここに持つ）。
  const pending = useRef<string | null>(null);
  // 外されるとき（「詳しい条件」を閉じたなど）は、待っている値をすぐに反映する（NumberInput と同じ。捨てない）。
  useEffect(
    () => () => {
      if (timer.current === null) return;
      clearTimeout(timer.current);
      timer.current = null;
      if (pending.current !== null) commitRef.current(pending.current);
      pending.current = null;
    },
    [],
  );

  const flush = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    pending.current = null;
    const el = ref.current;
    if (el && !el.validity.badInput) commitRef.current(el.value);
  };

  return (
    <input
      ref={ref}
      type="date"
      // 未指定（WebKit は今日の日付を薄く出す）と、指定した日付を見分けられるようにする。
      className={props.value === "" ? "empty" : undefined}
      defaultValue={props.value}
      aria-label={props.label}
      min="0001-01-01"
      max="9999-12-31"
      onChange={(e) => {
        if (e.target.validity.badInput) return;
        if (timer.current !== null) clearTimeout(timer.current);
        pending.current = e.target.value;
        timer.current = setTimeout(flush, DATE_DELAY_MS);
      }}
      onBlur={() => {
        if (timer.current !== null) flush();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") flush();
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// 並べ替え
// ---------------------------------------------------------------------------

function SortControl({ sort }: { sort: SearchSort }) {
  const dir = sortDirectionLabel(sort.direction);
  const inCollection = useApp((s) => (s.filter.collection_id ?? null) !== null);
  return (
    <span className="lib-filter-group">
      <select
        value={sort.key}
        aria-label="並べ替えの項目"
        title={sort.key === "capture_time" ? "並べ替え（撮影日時のない写真は、どちらの向きでも最後に並びます）" : "並べ替え"}
        onChange={(e) => actions.setSort({ ...sort, key: e.target.value as SortKey })}
      >
        {sortOptions(inCollection, sort.key).map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="btn ghost small icon-only"
        aria-label={`並べ替えの向き: ${dir}（押すと逆にする）`}
        title={`${dir}（押すと逆にする）`}
        onClick={() => actions.setSort(flipDirection(sort))}
      >
        <Icon name={sort.direction === "ascending" ? "arrowUp" : "arrowDown"} />
      </button>
    </span>
  );
}
