# VSS v4 開発メモ

## 処理の流れ

```
録音（無音で区切る、最長60秒）
 → 区間ごとに文字起こし（gpt-transcribe、用語リスト付き。使えなければ whisper-1）
 → 区間の掃除（用語の羅列・同じ言葉の繰り返しを除去）＋ 辞書による訂正
 → AI 1回で「話者・雑談の判定」「文脈による訂正候補」「テンプレート項目の抽出（根拠の区間ID付き）」
 → コードで検証（存在しない区間ID・テンプレート外の項目・雑談だけが根拠の項目は使わない／訂正は原文に語がある時だけ）
 → Stock 書式に整形、記載漏れ・数値の妥当性・要確認を表示
```

| ファイル | 役割 |
|---|---|
| `src/terms.js` | 用語リスト・決まった誤変換の辞書・カスタム辞書の読み取り |
| `src/templates.js` | テンプレートと項目、必須項目、動物種での調整 |
| `src/correct.js` | 区間の掃除と訂正 |
| `src/extract.js` | AIへの指示と JSON スキーマ、応答の検証 |
| `src/render.js` | カルテ文章・会話ログ・記載漏れ・数値チェック |
| `src/stt.js` | 文字起こし API の呼び出し（断られたら用語リストなし→whisper-1の順に送り直す） |
| `src/level-worklet.js` | マイクのレベル計測（ウィンドウが裏に回っても止まらない） |
| `src/pipeline.js` | 上の流れをまとめる |
| `app.js` | 画面・録音・API 呼び出し・Stock 用コピー |

## テスト（架空の例のみ）

```
node scripts/run_pipeline.mjs      # 訂正・抽出・整形（偽のAI応答）
node scripts/test_stt.cjs          # 音声認識の送り直し順
node scripts/test_worklet.cjs      # マイクのレベル計測
npm i jsdom && node scripts/ui_smoke.cjs   # 画面の配線（マイク・API はすべて偽物）
```

## 注意

- OpenAI は whisper-1 などの旧音声認識モデルを 2027年2月26日に提供終了予定と案内しています。既定は gpt-transcribe です。
- 話者（獣医師・ご家族など）は会話の内容からの推定です。
