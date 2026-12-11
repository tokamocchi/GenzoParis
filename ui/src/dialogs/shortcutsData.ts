// ショートカットの一覧（UX-02）の内容。登録は App.tsx（全体。キーワード・コレクションの B・Ctrl / ⌘ + K・N、スタック・仮想コピーの
// Ctrl / ⌘ + G・S・Shift + S・Ctrl / ⌘ + '、現像の画面のスナップショット・プリセットの Ctrl / ⌘ + N・Shift + N、地図の Shift + M を含む）・library/Grid.tsx（グリッドの移動・Enter・タイムラインの T）・
// viewer/Loupe.tsx（I・Z・等倍表示の Esc）・viewer/CompareView.tsx（比較表示の ←・→・↑・↓・Z・等倍表示の Esc）・
// viewer/SurveyView.tsx（選別表示の ←・→・/）・viewer/VideoPlayer.tsx（動画のスペース・J・K・L・,・.・M・Home・End）・
// develop/DevelopView.tsx（W・R・Z・J・I・V・O・Q・[・]・\・Y・
// Shift ＋ Y と、切り抜き・スポイト・ブラシ・スポット修正・等倍表示の間の Esc・Enter・Delete）が持つ。比較表示（C）・選別表示（N）を始めるキーは
// App.tsx。選別の「付けて次へ」（Shift + 評価・フラグ・ラベルのキー）・評価の上げ下げ（[・]）・選別の取り消し
// （Ctrl / ⌘ + Z）も App.tsx、グリッドの Z（等倍で開く）は library/Grid.tsx、選別表示の Z は viewer/SurveyView.tsx。
// ここは表示用の写しなので、キーを変えたらここも直す。

export interface ShortcutItem {
  /** keyboard.ts の書き方（"mod+shift+c" など）。表示は comboLabel で作る。 */
  keys: string[];
  label: string;
}

export interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "表示",
    items: [
      { keys: ["g"], label: "グリッド" },
      { keys: ["t"], label: "タイムライン表示の切り替え（グリッド。撮影日・イベントの見出しを入れて撮影日時の順に並べる）" },
      { keys: ["e"], label: "ルーペ" },
      { keys: ["c"], label: "比較表示（選択と候補の 2 枚を並べる）" },
      { keys: ["n"], label: "選別表示（選んだ写真を並べる）" },
      { keys: ["shift+m"], label: "地図（写真を撮影地に並べ、地図から探す。オンラインの地図を有効にしたときだけ地図を出す）" },
      { keys: ["d"], label: "現像" },
      { keys: ["Escape"], label: "グリッドに戻る（等倍表示・切り抜き・スポイトの間は、それを終える）" },
      { keys: ["ArrowLeft", "ArrowRight"], label: "前・次の写真（ルーペ・地図・現像）" },
      { keys: ["z"], label: "等倍表示（ルーペ・現像。グリッドでは、表示中の写真をルーペの等倍表示で開く）" },
      { keys: ["i"], label: "撮影情報の表示の切り替え（情報 1 → 情報 2 → なし。ルーペ・現像。項目は設定の「表示」）" },
    ],
  },
  {
    title: "動画（ルーペ）",
    items: [
      { keys: ["Space"], label: "再生・一時停止" },
      { keys: ["l"], label: "前へ再生（押すたびに 1・2・4・8 倍）" },
      { keys: ["j"], label: "後ろへ再生（押すたびに 1・2・4・8 倍）" },
      { keys: ["k"], label: "止める" },
      { keys: [",", "."], label: "1 コマ戻る・進む" },
      { keys: ["m"], label: "消音の切り替え" },
      { keys: ["Home", "End"], label: "先頭・最後へ" },
    ],
  },
  {
    title: "比較表示・選別表示",
    items: [
      { keys: ["ArrowLeft", "ArrowRight"], label: "比較: 候補を前・次の写真にする ／ 選別: 作業中の写真を移す" },
      { keys: ["ArrowUp"], label: "比較: 候補を選択にして、次の写真を候補にする" },
      { keys: ["ArrowDown"], label: "比較: 選択と候補を入れ替える" },
      {
        keys: ["z"],
        label:
          "比較: 等倍表示（2 枚のズーム・パンは同期。下の帯で同期を外せる） ／ 選別: 作業中の写真を等倍で大きく出す（枠のダブルクリックでも。← → で同じ場所のまま次の写真へ）",
      },
      { keys: ["/"], label: "選別: 作業中の写真を表示から外す（写真は消えない）" },
      { keys: ["Escape"], label: "等倍表示を終える ／ グリッドに戻る" },
    ],
  },
  {
    title: "選別",
    items: [
      { keys: ["0", "1", "2", "3", "4", "5"], label: "評価（★0〜5。比較表示・選別表示では作業中の写真に付ける）" },
      { keys: ["p"], label: "採用" },
      { keys: ["x"], label: "不採用" },
      { keys: ["u"], label: "フラグを外す" },
      { keys: ["6", "7", "8", "9"], label: "カラーラベル（赤・黄・緑・青。すべて同じラベルなら外す）" },
      {
        keys: ["shift+0", "shift+5", "shift+p", "shift+x", "shift+u", "shift+6", "shift+9"],
        label:
          "付けて次へ（Shift を押しながら、評価の 0〜5・フラグの P / X / U・ラベルの 6〜9。「自動で次へ」が切でも次の写真へ進む。選別表示では次の枠へ。比較表示では進まない）",
      },
      { keys: ["]", "["], label: "評価を 1 つ上げる・下げる（グリッド・ルーペ・比較・選別・地図。現像の画面では使えない）" },
      {
        keys: ["mod+z"],
        label: "評価・フラグ・カラーラベルの変更を取り消す（現像の画面の外。アプリを閉じる・別のカタログを開くと履歴は消える）",
      },
      { keys: ["mod+shift+z", "mod+y"], label: "取り消した評価・フラグ・カラーラベルの変更をやり直す（現像の画面の外）" },
    ],
  },
  {
    title: "キーワード・コレクション",
    items: [
      { keys: ["b"], label: "ターゲットコレクションに入れる（すべて入っていれば外す。ターゲットを決めていなければクイックコレクション）" },
      { keys: ["mod+f"], label: "テキストの検索欄へ（絞り込みの帯。ファイル名・キャプションで探す。Esc で消す）" },
      { keys: ["mod+k"], label: "キーワードの欄へ（グリッド・ルーペ。「場所 > 京都, 家族」の形で入れて Enter）" },
      { keys: ["mod+n"], label: "コレクションを作る（操作の対象の写真を入れられる）" },
    ],
  },
  {
    title: "スタック・仮想コピー",
    items: [
      { keys: ["mod+g"], label: "選んだ写真をスタックにまとめる（一番上は表示中の写真。作ったスタックは折りたたむ）" },
      { keys: ["mod+shift+g"], label: "スタックを解除（写真は消えない）" },
      { keys: ["s"], label: "スタックの展開・折りたたみ（印のクリックでも）" },
      { keys: ["shift+s"], label: "表示中の写真をスタックの一番上にする" },
      { keys: ["mod+'", "mod+shift+7"], label: "仮想コピーを作る（日本語配列は Shift + 7 の「'」。元の写真と同じスタックに入る）" },
    ],
  },
  {
    title: "選択（グリッド）",
    items: [
      { keys: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"], label: "選択を移す" },
      {
        keys: ["shift+ArrowLeft", "shift+ArrowRight", "shift+ArrowUp", "shift+ArrowDown"],
        label: "範囲を選ぶ",
      },
      { keys: ["Home", "End"], label: "先頭・最後" },
      { keys: ["PageUp", "PageDown"], label: "1 画面ぶん移す" },
      { keys: ["Enter"], label: "ルーペで開く" },
      { keys: ["mod+a"], label: "すべて選ぶ（先頭の 10,000 件まで）" },
      { keys: ["mod+d"], label: "選択を表示中の 1 枚だけにする" },
      { keys: ["mod+i"], label: "選択を反転（グリッド・地図。先頭の 10,000 件まで）" },
    ],
  },
  {
    title: "現像",
    items: [
      { keys: ["w"], label: "ホワイトバランスのスポイト" },
      { keys: ["r"], label: "切り抜き（もう一度押すと確定）" },
      { keys: ["Enter"], label: "切り抜きを確定" },
      { keys: ["Escape"], label: "切り抜き・スポイト・マスクのブラシ・スポット修正を取り消す・終える" },
      { keys: ["j"], label: "白飛び・黒つぶれの表示" },
      { keys: ["v"], label: "白黒・カラーの切り替え（処理バージョン 2 の写真。白黒のときはカラーミキサーが白黒ミキサーになる）" },
      { keys: ["o"], label: "マスクの重ねて表示（選んでいるマスクの範囲を赤で表示）" },
      { keys: ["[", "]"], label: "マスクのブラシ・スポット修正の大きさを小さく・大きく（道具を使っている間）" },
      { keys: ["q"], label: "スポット修正（クリックで円・ドラッグで線のゴミ・電線などを消す。もう一度押すと終わる）" },
      { keys: ["Delete", "Backspace"], label: "選んでいるスポットを除く（スポット修正の道具を使っている間）" },
      { keys: ["a"], label: "スポットを可視化（白黒の輪郭の表示でゴミを見つけやすくする。スポット修正の道具を使っている間）" },
      { keys: ["\\"], label: "ビフォー / アフター: ビフォーだけ（もう一度押すとアフター）" },
      { keys: ["y"], label: "ビフォー / アフター: 左右に並べる" },
      { keys: ["shift+y"], label: "ビフォー / アフター: 分割（左半分がビフォー）" },
      { keys: ["mod+z"], label: "取り消す（現像の操作）" },
      { keys: ["mod+shift+z", "mod+y"], label: "やり直す（現像の操作）" },
      { keys: ["mod+shift+c"], label: "現像設定をコピー" },
      { keys: ["mod+shift+v"], label: "現像設定を貼り付け（選んだ写真へ）" },
      { keys: ["mod+n"], label: "今の状態でスナップショットを作る（現像の画面。ほかの画面ではコレクションを作る）" },
      { keys: ["mod+shift+n"], label: "今の写真の設定から現像プリセットを作る（含める項目を選ぶ）" },
    ],
  },
  {
    title: "ファイル・そのほか",
    items: [
      { keys: ["mod+shift+i"], label: "取り込み" },
      { keys: ["mod+shift+e"], label: "書き出し" },
      { keys: ["mod+alt+shift+e"], label: "前回と同じ設定・同じ書き出し先で、すぐ書き出す（ダイアログを開かない）" },
      { keys: ["F2"], label: "ファイルの名前を変える（グリッド・ルーペ。1 枚なら名前を入れる、複数ならテンプレート）" },
      {
        keys: ["Delete", "Backspace"],
        label:
          "削除（カタログから除去など。仮想コピーだけを選んでいれば仮想コピーの削除）。手動のコレクションを表示している間は、そのコレクションから外す（写真は消えない）",
      },
      { keys: ["Tab"], label: "左右のパネルを隠す・出す（境目のドラッグで幅を変えられる）" },
      { keys: ["F7", "F8"], label: "左のパネル・右のパネルを隠す・出す" },
      { keys: ["F11"], label: "フルスクリーンの切り替え" },
      { keys: ["mod+,"], label: "設定" },
      { keys: ["shift+?"], label: "ショートカットの一覧" },
    ],
  },
];
