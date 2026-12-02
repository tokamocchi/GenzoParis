// 自動同期（DEV-39）: 現像中の写真の変更を、フィルムストリップで選んだほかの写真にも写す。
//
// - オンの間、利用者の変更が確定するたび（ドラッグでない変更・ドラッグの終わり）に、変わった項目のグループだけを
//   ほかの選んだ写真へ貼り付ける（コアの paste_settings。貼り付け先の処理バージョンは変えない。履歴の名前は
//   「自動同期」）。続けて変えたときは少し待ってまとめて送る。
// - 写す値は「変わったグループの今の値」（差分ではない。Lightroom の自動同期と同じ）。
// - Undo / Redo・履歴の移動・貼り付けは写さない（ほかの写真は、それぞれの履歴から取り消せる）。
// - 既定はオフで、保存しない（アプリを開き直すとオフ。知らないうちに複数の写真を変えないため）。
// - カタログを開いた・閉じたらオフにして、送り待ち・列の分を捨てる（variant の ID はカタログの中だけの番号
//   なので、前のカタログの変更を、別のカタログの同じ番号の写真に写さない）。

import * as core from "../api/core";
import type { DevelopSettings, SettingGroups, VariantId } from "../api/types";
import { loadedSummaries } from "../dialogs/loadedItems";
import { preparePasteTargets } from "../dialogs/pasteLogic";
import { actions, appStore, onCatalogChanged } from "./app";
import { changedGroups, unionGroups } from "./autoSyncLogic";
import { developStore, onSettingsCommitted } from "./develop";
import { createStore, useStore } from "./store";

/** 続けて変えたときにまとめるための待ち時間（ms）。 */
const SYNC_DELAY_MS = 400;

export interface AutoSyncState {
  enabled: boolean;
  /** 送っている間。 */
  busy: boolean;
  /** 最後に写した写真の数（まだ写していなければ null）。 */
  lastCount: number | null;
}

export const autoSyncStore = createStore<AutoSyncState>({ enabled: false, busy: false, lastCount: null });

export function useAutoSync<T>(selector: (s: AutoSyncState) => T): T {
  return useStore(autoSyncStore, selector);
}

/** 比べる元（最後に写した・オンにした・写真を開いたときの設定）。 */
let base: { variantId: VariantId; settings: DevelopSettings } | null = null;
/** 送り待ちの変更（写真 1 枚の分）。 */
interface Batch {
  variantId: VariantId;
  settings: DevelopSettings;
  groups: Required<SettingGroups>;
  targets: VariantId[];
  /** 送り待ちに入れたときの「オンの回」（[`session`]）。 */
  session: number;
}
let waiting: Batch | null = null;
/**
 * オンの回の番号（オフにするたび・カタログを開いた・閉じたたびに増える）。列に入って順番を待っている分は、
 * オフにした後は送らない: 送る前にオンに戻されても、前の回の分は送らない。
 */
let session = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let chain: Promise<void> = Promise.resolve();

function* knownSummaries() {
  yield* actions.selectedSummaries();
  yield* loadedSummaries();
}

/** 写す先（選んだ写真から、現像中の写真と動画を除く）。 */
function syncTargets(current: VariantId): VariantId[] {
  const { selection } = appStore.get();
  return preparePasteTargets(selection.ids, current, knownSummaries()).ids;
}

function resetBase(): void {
  const d = developStore.get();
  base = d.variantId !== null && d.state && d.settings ? { variantId: d.variantId, settings: d.settings } : null;
}

/**
 * 送り待ちの変更を取り出して、送る列に入れる。取り出した分をその場で渡すので、列の順番が来る前に `waiting` が
 * 別の写真の変更に置き換わっても、取りこぼさない。
 */
function queueWaiting(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  const w = waiting;
  waiting = null;
  if (w) chain = chain.then(() => send(w));
}

async function send(w: Batch): Promise<void> {
  if (!autoSyncStore.get().enabled || w.session !== session || w.targets.length === 0) return;
  autoSyncStore.set({ busy: true });
  try {
    const report = await core.pasteSettings(w.settings, w.targets, w.groups, "keep", true);
    autoSyncStore.set({ lastCount: report.count });
    if (report.needs_upgrade > 0) {
      actions.notify(
        "warning",
        `自動同期: ${report.needs_upgrade.toLocaleString()} 枚は処理バージョンが古く、写した項目の一部が使われません（処理バージョンを更新すると使えます）`,
      );
    }
  } catch (e) {
    actions.reportError(e, "自動同期でほかの写真に写せません");
  } finally {
    autoSyncStore.set({ busy: false });
  }
}

function onCommitted(): void {
  if (!autoSyncStore.get().enabled) return;
  const d = developStore.get();
  if (d.variantId === null || !d.state || !d.settings) return;
  if (!base || base.variantId !== d.variantId) {
    // 比べる元がない（写真を開いた直後など）: 今の設定を元にして、次の変更から写す。
    base = { variantId: d.variantId, settings: d.settings };
    return;
  }
  const groups = changedGroups(base.settings, d.settings);
  base = { variantId: d.variantId, settings: d.settings };
  if (groups === null) return;
  const targets = syncTargets(d.variantId);
  if (targets.length === 0) return;
  // 別の写真の送り待ちがあれば先に送る（写真を切り替えた直後の変更。その写真の分を取り出して列に入れる）。
  if (waiting && waiting.variantId !== d.variantId) queueWaiting();
  waiting = {
    variantId: d.variantId,
    settings: d.settings,
    groups: unionGroups(waiting?.groups ?? null, groups) ?? groups,
    targets,
    session,
  };
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(queueWaiting, SYNC_DELAY_MS);
}

/** 自動同期をオン・オフにする。 */
export function setAutoSync(enabled: boolean): void {
  if (autoSyncStore.get().enabled === enabled) return;
  if (!enabled) {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    waiting = null;
    // 列に入った分（前の送信が終わるのを待っている分）も送らない。
    session += 1;
  }
  resetBase();
  autoSyncStore.set({ enabled, lastCount: null });
}

/** カタログを開いた・閉じた: 前のカタログの分を捨てて、オフにする。 */
function onCatalogChange(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  waiting = null;
  session += 1;
  base = null;
  if (autoSyncStore.get().enabled) autoSyncStore.set({ enabled: false, lastCount: null });
}

let installed = false;

/** 変更の確定と写真の切り替えを見張る（アプリの起動時に 1 回）。 */
export function installAutoSync(): void {
  if (installed) return;
  installed = true;
  onSettingsCommitted(onCommitted);
  onCatalogChanged(onCatalogChange);
  // 写真を開いた・開き直したら、その設定を比べる元にする（開く前の写真との差を写さない）。
  let seenVariant: VariantId | null = null;
  let seenState: unknown = null;
  developStore.subscribe(() => {
    const d = developStore.get();
    if (d.variantId !== seenVariant || (d.state !== seenState && (seenState === null || d.state === null))) {
      seenVariant = d.variantId;
      seenState = d.state;
      resetBase();
    } else if (d.state !== seenState) {
      // Undo / Redo・履歴の移動・貼り付けでコアの状態が変わった: 今の設定を元にする（その変更は写さない）。
      seenState = d.state;
      if (waiting === null) resetBase();
    }
  });
}
