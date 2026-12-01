// 設定の「表示」: 差し色（styles/accent.ts）と、ルーペ上の撮影情報（LIB-17）の項目（情報 1・情報 2）。I で「情報 1 → 情報 2 → なし」と切り替える。
//
// この PC のブラウザーの保存領域に覚える（viewer/infoItems.ts。カタログには保存しない）。

import { INFO_DEFAULTS, INFO_ITEMS, type InfoSets, setInfoSets, toggleInfoItem, useInfo } from "../viewer/infoItems";
import { comboLabel } from "../keyboard";
import { accentByKey, ACCENTS, setAccent, useAccent } from "../styles/accent";

export function SettingsView() {
  const sets = useInfo((s) => s.sets);
  const set = (which: keyof InfoSets, item: (typeof INFO_ITEMS)[number]["item"], on: boolean) =>
    setInfoSets({ ...sets, [which]: toggleInfoItem(sets[which], item, on) });
  const accent = useAccent();
  return (
    <>
      <div className="dlg-section">
        <h3>差し色</h3>
        <p className="muted">
          ボタン・チェック・選択中の表示などに使う色です。現像とルーペの画面では、写真の色の判断を妨げないよう少し暗くします。この PC に覚えます。
        </p>
        {/* ラジオボタンの並びとして操作できるようにする: Tab で止まるのは選んでいる 1 つだけで、矢印・Home・End で
            選ぶ色を移す（フォーカスも一緒に移す）。 */}
        <div
          className="dlg-row"
          role="radiogroup"
          aria-label="差し色"
          onKeyDown={(e) => {
            const next = accentByKey(accent, e.key);
            if (next === null) return;
            e.preventDefault();
            e.stopPropagation();
            setAccent(next);
            e.currentTarget.querySelector<HTMLElement>(`[data-accent-id="${next}"]`)?.focus();
          }}
        >
          {ACCENTS.map((a) => (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={accent === a.id}
              tabIndex={accent === a.id ? 0 : -1}
              data-accent-id={a.id}
              className={`btn${accent === a.id ? " active" : ""}`}
              onClick={() => setAccent(a.id)}
            >
              <span className="accent-dot" style={{ background: a.color }} />
              {a.label}
            </button>
          ))}
        </div>
      </div>
      <div className="dlg-section">
        <h3>ルーペ上の撮影情報</h3>
        <p className="muted">
          ルーペと現像の画面で {comboLabel("i")} を押すと「情報 1 → 情報 2 → なし」の順に切り替わります。それぞれに出す項目を選んでください。
        </p>
        <table className="info-items">
          <thead>
            <tr>
              <th>項目</th>
              <th>情報 1</th>
              <th>情報 2</th>
            </tr>
          </thead>
          <tbody>
            {INFO_ITEMS.map((d) => (
              <tr key={d.item}>
                <td>{d.label}</td>
                {(["info1", "info2"] as const).map((which) => (
                  <td key={which}>
                    <input
                      type="checkbox"
                      aria-label={`${which === "info1" ? "情報 1" : "情報 2"}: ${d.label}`}
                      checked={sets[which].includes(d.item)}
                      onChange={(e) => set(which, d.item, e.target.checked)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="dlg-row end">
          <button type="button" className="btn small" onClick={() => setInfoSets(INFO_DEFAULTS)}>
            既定に戻す
          </button>
        </div>
      </div>
    </>
  );
}
