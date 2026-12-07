// 取り込みの設定の入力（IMP-01〜IMP-07）: 方法（その場で追加・コピーして追加）、コピー先・フォルダの規則・ファイル名の
// 規則、取り込み時に当てる現像プリセット、取り込み時に付けるキーワード・メタデータ、サブフォルダ、重複と思われる
// もの・RAW と同時記録の JPEG の扱い。取り込みの選別画面（ImportReview.tsx。IMP-10）の右のパネルに出す。
//
// 入力の値（form・choice）は選別画面が持つ（コピー先の内訳・取り込むボタンに使うため）。ここは表示と、
// テンプレートの入力欄の操作だけを持つ。

import { useRef } from "react";

import type { MetadataField, NamePreview, PairFiles, PresetInfo } from "../api/types";
import { describeGroups, groupPresets } from "../develop/presetLogic";
import { COPYRIGHT_STATUS_OPTIONS, MAX_METADATA_CHARS, METADATA_GROUPS } from "../library/metadataEdit";
import {
  FOLDER_RULE_OPTIONS,
  type ImportChoice,
  PAIR_FILES_OPTIONS,
  type ImportForm,
  TEMPLATE_PRESETS,
  TEMPLATE_TOKENS,
  type importPresetChoice,
  insertToken,
  metadataCount,
} from "./importLogic";
import { PathBox } from "./parts";

export function ImportSettings(props: {
  form: ImportForm;
  update: (patch: Partial<ImportForm>) => void;
  choice: ImportChoice;
  setChoice: (next: (c: ImportChoice) => ImportChoice) => void;
  /** 名前の例（コピーしないとき・まだなら null）。 */
  preview: NamePreview | null;
  presetChoice: ReturnType<typeof importPresetChoice>;
  developPresets: PresetInfo[] | null;
  presetsError: string | null;
  /** フォルダの選択を開いている間（「参照…」を押せない）。 */
  choosing: boolean;
  onChooseDestination: () => void;
}) {
  const { form, update, choice, setChoice, preview, presetChoice, developPresets, presetsError, choosing } = props;
  const templateRef = useRef<HTMLInputElement>(null);
  const setField = (field: MetadataField, value: string) => update({ fields: { ...form.fields, [field]: value } });
  const addToken = (token: string) => {
    const el = templateRef.current;
    const { text, cursor } = insertToken(form.template, token, el?.selectionStart, el?.selectionEnd);
    update({ template: text });
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(cursor, cursor);
    });
  };
  const previewError = form.copy ? (preview?.error ?? null) : null;
  const tagCount = metadataCount(form);
  const usesText = form.template.includes("{text}");
  const usesSeq = form.template.includes("{seq}");

  return (
    <>
      <div className="dlg-section">
        <h3>方法</h3>
        <div className="dlg-options" role="radiogroup" aria-label="取り込みの方法">
          <label className={`dlg-option${form.copy ? "" : " on"}`}>
            <input type="radio" name="import-mode" checked={!form.copy} onChange={() => update({ copy: false })} />
            <span className="title">その場で追加</span>
            <span className="desc">元のファイルをコピー・移動せず、今の場所のままカタログに登録します</span>
          </label>
          <label className={`dlg-option${form.copy ? " on" : ""}`}>
            <input type="radio" name="import-mode" checked={form.copy} onChange={() => update({ copy: true })} />
            <span className="title">コピーして追加</span>
            <span className="desc">
              SD カードなどから、コピー先のフォルダへ規則に従ってコピーし、内容を元と照合してから登録します（元のファイルは変更・削除しません）
            </span>
          </label>
        </div>
      </div>
      {form.copy && (
        <div className="dlg-section">
          <h3>コピー先</h3>
          <div className="field">
            <label>フォルダ</label>
            <div className="dlg-row">
              <div className="dlg-grow">
                <PathBox path={form.destination} empty="コピー先のフォルダを選んでください" box />
              </div>
              <button className="btn" onClick={() => props.onChooseDestination()} disabled={choosing}>
                参照…
              </button>
            </div>
          </div>
          <div className="field">
            <label htmlFor="import-folder-rule">中のフォルダ</label>
            <select
              id="import-folder-rule"
              value={form.folderRule}
              onChange={(e) => update({ folderRule: e.target.value as ImportForm["folderRule"] })}
            >
              {FOLDER_RULE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <label className="dlg-check">
            <input type="checkbox" checked={form.rename} onChange={(e) => update({ rename: e.target.checked })} />
            <span>
              ファイル名を変える
              <span className="desc">外すと元の名前のままコピーします（同じ名前があれば「-1」などを付けます。上書きしません）</span>
            </span>
          </label>
          {form.rename && (
            <>
              <div className="field">
                <label htmlFor="import-template">ファイル名</label>
                <div className="dlg-row">
                  <input
                    id="import-template"
                    ref={templateRef}
                    className="dlg-grow"
                    type="text"
                    value={form.template}
                    spellCheck={false}
                    onChange={(e) => update({ template: e.target.value })}
                  />
                  <select
                    aria-label="ひな形"
                    value=""
                    onChange={(e) => e.target.value && update({ template: e.target.value })}
                  >
                    <option value="">ひな形…</option>
                    {TEMPLATE_PRESETS.map((p) => (
                      <option key={p.template} value={p.template}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="field">
                <span />
                <div className="import-tokens" aria-label="項目を入れる">
                  {TEMPLATE_TOKENS.map((t) => (
                    <button
                      key={t.token}
                      type="button"
                      className="btn small ghost"
                      title={`${t.token} を入れる`}
                      onClick={() => addToken(t.token)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>
              {usesText && (
                <div className="field">
                  <label htmlFor="import-custom-text">任意の文字</label>
                  <input
                    id="import-custom-text"
                    type="text"
                    value={form.customText}
                    placeholder="例: 京都旅行"
                    onChange={(e) => update({ customText: e.target.value })}
                  />
                </div>
              )}
              {usesSeq && (
                <div className="field">
                  <label htmlFor="import-seq-start">連番</label>
                  <div className="dlg-row">
                    <span className="muted">開始</span>
                    <input
                      id="import-seq-start"
                      className="dlg-inline-num"
                      type="number"
                      min={0}
                      step={1}
                      value={form.sequenceStart}
                      onChange={(e) => update({ sequenceStart: e.target.value })}
                    />
                    <label htmlFor="import-seq-digits" className="muted">
                      桁数
                    </label>
                    <input
                      id="import-seq-digits"
                      className="dlg-inline-num"
                      type="number"
                      min={1}
                      max={9}
                      step={1}
                      value={form.sequenceDigits}
                      onChange={(e) => update({ sequenceDigits: Number(e.target.value) })}
                    />
                    <span className="hint">RAW と JPEG の組は 1 つに数えます</span>
                  </div>
                </div>
              )}
            </>
          )}
          <div className="import-preview">
            <div className="hint">名前の例（見本の写真。撮影日時の順に連番を付けます）</div>
            {previewError ? (
              <div className="dlg-field-error">{previewError}</div>
            ) : (
              preview?.examples.map((e) => (
                <div key={e.source} className="import-preview-row" title={`撮影日時 ${e.captured}`}>
                  <span className="muted">{e.source}</span>
                  <span className="muted"> → </span>
                  <span>{e.destination}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
      <div className="dlg-section">
        <h3>取り込み時に当てる現像プリセット</h3>
        <div className="field">
          <label htmlFor="import-develop-preset">プリセット</label>
          <select
            id="import-develop-preset"
            value={form.developPreset}
            onChange={(e) => update({ developPreset: e.target.value })}
          >
            <option value="">なし（何も当てない）</option>
            {form.developPreset !== "" && (developPresets === null || presetChoice.preset === null) && (
              <option value={form.developPreset}>
                {developPresets === null ? "前回選んだプリセット" : "（見つからないプリセット）"}
              </option>
            )}
            {groupPresets((developPresets ?? []).filter((p) => p.problem === null)).map((g) =>
              g.folder === "" ? (
                g.presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))
              ) : (
                <optgroup key={g.folder} label={g.folder}>
                  {g.presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </optgroup>
              ),
            )}
            {presetChoice.preset?.problem && (
              <option value={presetChoice.preset.id}>{presetChoice.preset.name}（使えません）</option>
            )}
          </select>
        </div>
        {presetChoice.preset && presetChoice.problem === null && (
          <p className="hint">含める項目: {describeGroups(presetChoice.preset.groups)}</p>
        )}
        {presetsError && <p className="hint">現像プリセットの一覧を読めません: {presetsError}</p>}
        <p className="hint">
          新しく登録した写真に当てます（動画・登録済みの写真には当てません）。当てた写真は、取り込みの後に現像結果からサムネイルを作り直します。元のファイルは変えません。
        </p>
      </div>
      <details className="import-tags">
        <summary>
          取り込み時に付けるキーワード・メタデータ{tagCount > 0 ? `（${tagCount} 件）` : ""}
        </summary>
        <p className="hint">
          新しく登録した写真すべてに付けます（登録済みの写真は変えません）。空の項目は付けません。元のファイルには書き込みません。
        </p>
        <div className="field">
          <label htmlFor="import-keywords">キーワード</label>
          <input
            id="import-keywords"
            type="text"
            value={form.keywords}
            placeholder="場所 > 京都, 家族"
            onChange={(e) => update({ keywords: e.target.value })}
          />
        </div>
        {METADATA_GROUPS.map((g) => (
          <details key={g.id} className="import-tag-group" open={g.id === "creator" || g.id === "copyright"}>
            <summary>{g.title}</summary>
            {g.fields.map((d) => (
              <div key={d.field} className="field">
                <label htmlFor={`import-meta-${d.field}`}>{d.label}</label>
                {d.select ? (
                  <select
                    id={`import-meta-${d.field}`}
                    value={form.fields[d.field] ?? ""}
                    onChange={(e) => setField(d.field, e.target.value)}
                  >
                    {COPYRIGHT_STATUS_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.value === "" ? "付けない" : o.label}
                      </option>
                    ))}
                  </select>
                ) : d.multiline ? (
                  <textarea
                    id={`import-meta-${d.field}`}
                    rows={2}
                    maxLength={MAX_METADATA_CHARS}
                    value={form.fields[d.field] ?? ""}
                    onChange={(e) => setField(d.field, e.target.value)}
                  />
                ) : (
                  <input
                    id={`import-meta-${d.field}`}
                    type={d.inputType ?? "text"}
                    maxLength={MAX_METADATA_CHARS}
                    value={form.fields[d.field] ?? ""}
                    onChange={(e) => setField(d.field, e.target.value)}
                  />
                )}
              </div>
            ))}
          </details>
        ))}
      </details>
      <label className="dlg-check">
        <input type="checkbox" checked={form.recursive} onChange={(e) => update({ recursive: e.target.checked })} />
        <span>
          サブフォルダも含める
          <span className="desc">フォルダの中のフォルダもすべて取り込みます</span>
        </span>
      </label>
      <label className="dlg-check">
        <input
          type="checkbox"
          checked={choice.skipDuplicates}
          onChange={(e) => setChoice((c) => ({ ...c, skipDuplicates: e.target.checked }))}
        />
        <span>
          重複と思われるものを取り込まない
          <span className="desc">
            内容が同じファイルが別の場所で登録済みなら登録しません（大きさと先頭・末尾で候補を探し、ファイル全体の内容を比べて確かめます）。取り込まなかったファイルは結果に出します
          </span>
        </span>
      </label>
      <label className="dlg-check">
        <input
          type="checkbox"
          checked={choice.separateRawJpeg}
          onChange={(e) => setChoice((c) => ({ ...c, separateRawJpeg: e.target.checked }))}
        />
        <span>
          RAW と同時記録の JPEG を別々の写真として取り込む
          <span className="desc">
            外すと、同じフォルダで拡張子だけが違う RAW と JPEG を 1 枚の写真（RAW が主、JPEG は付属）にまとめます
          </span>
        </span>
      </label>
      <div className="field">
        <label htmlFor="import-pair-files">RAW と JPEG の両方があるとき</label>
        <select
          id="import-pair-files"
          value={choice.pairFiles}
          onChange={(e) => setChoice((c) => ({ ...c, pairFiles: e.target.value as PairFiles }))}
        >
          {PAIR_FILES_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <div className="dlg-note">
        片方だけにすると、同じフォルダで拡張子だけが違うもう片方は取り込みません（片方しかない写真は取り込みます）
      </div>
    </>
  );
}
