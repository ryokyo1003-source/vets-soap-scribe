'use strict';

// ============================================================
//  Vets SOAP Scribe — カルテ文章作成ツール（v4: データ非保存）
//
//  設計方針:
//  - 患者データ・診察記録・音声はアプリに一切保存しない。
//    カルテの保管は Stock（電子カルテ）側で行う。
//  - 生成したカルテはウィンドウを閉じるまでメモリ内にのみ保持。
//  - 保存するのは設定（APIキー・用語辞書等、localStorage）のみ。
// ============================================================

// ─── Settings (localStorage) ─────────────────────────────────
var Settings = {
  _k: function (k) { return 'vss_' + k; },
  get: function (k) { return localStorage.getItem(this._k(k)) || ''; },
  set: function (k, v) { localStorage.setItem(this._k(k), v); },
  load: function () {
    document.getElementById('sApiKey').value     = this.get('api_key');
    document.getElementById('sRefData').value    = this.get('ref_data');
    document.getElementById('sCustomDict').value = this.get('custom_dict');
    var provider = this.get('llm_provider') || 'openai';
    document.getElementById('sLlmProvider').value = provider;
    document.getElementById('sAnthropicKey').value = this.get('anthropic_key');
    document.getElementById('anthropicKeyGroup').style.display = provider === 'claude' ? 'block' : 'none';
    document.getElementById('sSttModel').value = this.get('stt_model') || 'gpt-transcribe';
    document.getElementById('sClaudeModel').value = this.get('claude_model') || 'claude-opus-5-5';
  },
  save: function () {
    this.set('api_key',       document.getElementById('sApiKey').value.trim());
    this.set('ref_data',      document.getElementById('sRefData').value.trim());
    this.set('custom_dict',   document.getElementById('sCustomDict').value.trim());
    this.set('llm_provider',  document.getElementById('sLlmProvider').value);
    this.set('anthropic_key', document.getElementById('sAnthropicKey').value.trim());
    this.set('stt_model',     document.getElementById('sSttModel').value);
    this.set('claude_model',  document.getElementById('sClaudeModel').value);
  }
};


// ─── Fetch with timeout ─────────────────────────────────────
// 並列リクエスト（チャンク分割Whisper等）に対応するため、リクエストごとに
// AbortControllerを持ち、キャンセル時は実行中の全リクエストを中断する
var _activeControllers = new Set();
function fetchWithTimeout(url, options, timeoutMs) {
  timeoutMs = timeoutMs || 120000; // default 2 minutes
  var controller = new AbortController();
  _activeControllers.add(controller);
  options = Object.assign({}, options, { signal: controller.signal });
  var timer = setTimeout(function () { controller.abort(); }, timeoutMs);
  return fetch(url, options).finally(function () {
    clearTimeout(timer);
    _activeControllers.delete(controller);
  });
}
function cancelCurrentRequest() {
  _activeControllers.forEach(function (c) { c.abort(); });
  _activeControllers.clear();
}


// ─── State ───────────────────────────────────────────────────
var State = {
  audioSegments: [],   // [{ blob, start, end, peak, take }]（区間ごと、start/endは秒）
  take: 1,             // 何回目の録音か（追記録音で増える）
  chunkStartMs: 0,     // 録音中の区間の開始時刻（録音時計）
  appendTo: null,      // 追記録音の対象カルテid
  mediaStream: null,
  mediaRecorder: null,
  timerInterval: null,
  timerSeconds: 0,
  recState: 'idle',        // 'idle' | 'recording' | 'paused'
  currentKarteId: null,    // 結果パネルに表示中のカルテ（Session内のid）
  maxAudioLevel: 0,        // 録音セッション全体でのピーク音量（0〜1）
  levelMeterActive: false, // レベルメーターが正常に動作したか
  currentChunkPeak: 0,     // 録音中セグメントのピーク音量

  resetRec: function () {
    this.audioSegments = [];
    this.mediaStream = null;
    this.mediaRecorder = null;
    this.timerInterval = null;
    this.timerSeconds = 0;
    this.recState = 'idle';
    this.maxAudioLevel = 0;
    this.levelMeterActive = false;
    this.currentChunkPeak = 0;
    this.chunkStartMs = 0;
  }
};


// ─── SOAP helpers ────────────────────────────────────────────
var SOAP = {
  parseSections: function (text) {
    var s = {};
    var keys = ['S','O','A','P','処置・処方・費用','MEMO'];
    keys.forEach(function (k, i) {
      var start = text.indexOf('[' + k + ']');
      if (start === -1) { s[k] = ''; return; }
      var nextIdx = Infinity;
      keys.slice(i + 1).forEach(function (nk) {
        var ni = text.indexOf('[' + nk + ']');
        if (ni !== -1 && ni < nextIdx) nextIdx = ni;
      });
      s[k] = text.slice(start + k.length + 2, nextIdx === Infinity ? undefined : nextIdx).trim();
    });
    s['処置'] = s['処置・処方・費用'] || '';
    return s;
  },

  clean: function (text) {
    text = coerceToText(text); // 文字列以外が渡されても落ちないように
    return text
      .replace(/^[・▪]\s*$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  },

  detectSpecialty: function (text, species) {
    var extra = '';
    species = (species || '').toLowerCase();

    // 鳥・エキゾチック動物の検出（種別 or 会話内容から）
    if (species === '鳥' || /鳥|インコ|オウム|文鳥|セキセイ|オカメ|ヨウム|九官鳥|フィンチ|爪切り.*鳥|羽|嘴|クチバシ|そのう|総排泄腔/.test(text)) {
      extra += '\n# 鳥類（エキゾチック）診察 — 必須の音声認識補正ルール\n'
        + 'この患者は鳥です。以下の誤変換を必ず修正すること：\n'
        + '- 発症/発生 → 「発情」（鳥の繁殖行動）\n'
        + '- 丹尿/短尿 → 「多尿」（鳥は発情すると多尿になる）\n'
        + '- 散乱/参卵 → 「産卵」\n'
        + '- リューブリン/リューブリング → 「リュープリン」（GnRHアゴニスト、発情抑制に使用）\n'
        + '- 肉ずり/肉づり → 「肉付き」（ボディコンディション）\n'
        + '- 津貝/ツカイ → 「ツガイ」（ペア）\n'
        + '- シート → 「シード」（鳥の餌、種子食）\n'
        + '- ペレット、シード、補助食、ネクトン、ビタミン剤は鳥の食餌用語\n'
        + '- そのう（素嚢）、総排泄腔、蝋膜、風切羽は鳥の解剖用語\n\n'
        + '# 鳥類カルテの記載ルール\n'
        + '- 体重はグラム(g)で記載（例: BW: 79g）。kgに変換しないこと。\n'
        + '- [S]はご家族の主訴・報告のみ。[O]に獣医師の診察所見・体重・ボディコンディション。\n'
        + '- 発情関連: 産卵歴、多尿、巣作り行動、吐き戻し行動の有無を記載。\n';
    }

    if (/痒|かゆ|掻く|舐める|脱毛|湿疹|皮膚|アポキル|外耳炎|アトピー|膿皮|紅斑|丘疹|膿疱/.test(text)) {
      extra += '\n# 皮膚科特化指示\n[O]に皮膚所見（部位・性状・範囲）、痒みスコア(0-10)、スクレーピング所見を記載。[A]に鑑別診断リスト、[P]に外用・内服・薬浴計画を詳細に記載。';
    }
    if (/心雑音|心臓|僧帽弁|不整脈|ピモベンダン|フォルテコール|拡張型|心筋症|聴診/.test(text)) {
      extra += '\n# 循環器特化指示\n[O]に心雑音グレード・最強点・HR・CRT・RR、エコー所見(LA/Ao,LVIDd,FS%)を記載。[A]にACVIMステージを記載。';
    }
    if (/ワクチン|予防接種|狂犬病|混合ワクチン|ロット番号/.test(text)) {
      extra += '\n# 予防接種特化指示\n[P]にワクチン正式名称・メーカー・ロット番号・次回接種日・接種部位・副反応説明を必ず記載。';
    }
    if (/歯石|歯周病|スケーリング|抜歯|不正咬合|歯肉|歯肉炎|口内炎|口腔|口臭/.test(text)) {
      extra += '\n# 歯科特化指示\n[O]に口腔内所見（歯石スコア・歯肉状態・動揺歯・欠歯・口臭）、歯式を記載。[P]にスケーリング/抜歯/投薬計画を記載。';
    }
    return extra;
  },

  // 患者情報の貼り付けテキストから動物種をざっくり検出（体重妥当性チェック用）
  detectSpeciesFromText: function (text) {
    if (!text) return '';
    if (/うさぎ|ウサギ|兎|ネザーランド|ホーランドロップ|ミニレッキス/.test(text)) return 'うさぎ';
    if (/ハムスター/.test(text)) return 'ハムスター';
    if (/フェレット/.test(text)) return 'フェレット';
    if (/モルモット/.test(text)) return 'モルモット';
    if (/チンチラ/.test(text)) return 'チンチラ';
    if (/デグー/.test(text)) return 'デグー';
    if (/鳥|インコ|オウム|文鳥|セキセイ/.test(text)) return '鳥';
    if (/猫|ネコ/.test(text)) return '猫';
    if (/犬|イヌ/.test(text)) return '犬';
    return '';
  },

  checkMissing: function (soapText, mode, patient) {
    var warn = [];
    if (!/主訴：/.test(soapText)) warn.push('⚠️ [S] 主訴が未記載です');
    if (mode === 'soap') {
      if (!/BW:/.test(soapText)) warn.push('⚠️ [O] 体重(BW)が未記載です');
      if (!/T:/.test(soapText))  warn.push('⚠️ [O] 体温(T)が未記載です');
    }

    // 数値の妥当性チェック
    var bwMatch = soapText.match(/BW:\s*([\d.]+)\s*kg/i);
    if (bwMatch) {
      var bw = parseFloat(bwMatch[1]);
      var species = (patient && patient.species) ? patient.species : '';

      // 種別ごとの体重範囲（kg）
      var weightRanges = {
        '犬':     { min: 0.5,  max: 80,  label: '犬' },
        '猫':     { min: 1.0,  max: 12,  label: '猫' },
        'うさぎ': { min: 0.5,  max: 6,   label: 'うさぎ' },
        '鳥':     { min: 0.01, max: 1.5, label: '鳥' },
        'ハムスター': { min: 0.02, max: 0.06, label: 'ハムスター' },
        'フェレット': { min: 0.5,  max: 2.5,  label: 'フェレット' },
        'モルモット': { min: 0.5,  max: 1.5,  label: 'モルモット' },
        'チンチラ':   { min: 0.3,  max: 0.8,  label: 'チンチラ' },
        'デグー':     { min: 0.15, max: 0.35, label: 'デグー' }
      };

      var range = weightRanges[species];
      if (range) {
        if (bw < range.min) warn.push('⚠️ [O] 体重 ' + bw + 'kg は' + range.label + 'として異常に軽い（通常 ' + range.min + '〜' + range.max + 'kg）。Whisperの数値誤認識の可能性あり');
        if (bw > range.max) warn.push('⚠️ [O] 体重 ' + bw + 'kg は' + range.label + 'として異常に重い（通常 ' + range.min + '〜' + range.max + 'kg）');
      }
      // 種別不明でも極端な値を検出
      if (bw < 0.01) warn.push('⚠️ [O] 体重 ' + bw + 'kg は異常値です。Whisperの数値誤認識の可能性あり');
    }

    // 体温チェック（全種共通）
    var tMatch = soapText.match(/T:\s*([\d.]+)\s*℃/i);
    if (tMatch) {
      var temp = parseFloat(tMatch[1]);
      if (temp > 0 && temp < 35) warn.push('⚠️ [O] 体温 ' + temp + '℃ は異常に低い（通常37〜40℃）。数値誤認識の可能性あり');
      if (temp > 42) warn.push('⚠️ [O] 体温 ' + temp + '℃ は異常に高い（通常37〜40℃）');
    }

    // 手術時間チェック（全身麻酔を伴う処置で5分未満は疑わしい）
    var surgeryMatch = soapText.match(/手術時間[：:]*\s*([\d.]+)\s*[〜~～\-−ー]\s*([\d.]+)?\s*分/);
    if (!surgeryMatch) surgeryMatch = soapText.match(/([\d.]+)\s*[〜~～\-−ー]\s*([\d.]+)\s*分.*(?:手術|オペ|麻酔)/);
    if (surgeryMatch) {
      var surgMin = parseFloat(surgeryMatch[1]);
      if (surgMin < 10) warn.push('⚠️ [P] 手術時間 ' + surgeryMatch[0] + ' は短すぎる可能性あり。Whisperの数値誤認識（例: 30分→3分）を確認してください');
    }

    return warn;
  },

  // Stock書式の日付行（例: [20260704]（土））
  stockDateLine: function (d) {
    var days = ['日','月','火','水','木','金','土'];
    return '[' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + ']（' + days[d.getDay()] + '）';
  },

  // 1セクション分をStockカルテ書式に整形（見出しなし）
  formatSectionForStock: function (key, content) {
    var lines = [];
    if (!content) return '';

    if (key === 'S') {
      content.split('\n').forEach(function (line) {
        line = line.trim();
        if (!line) return;
        if (/^食欲：/.test(line)) { lines.push('', line); return; }
        if (/^問診時$/.test(line)) return;
        line = line.replace(/^[・▪]\s*/, '');
        if (line) lines.push('■ ' + line);
      });
    } else if (key === 'O') {
      content.split('\n').forEach(function (line) {
        line = line.trim();
        if (!line) return;
        // バイタル行（BW:/T:/P:/CM:/R: で始まる行）は ■ を付けずにそのまま
        if (/^(BW|T|P|CM|R):/.test(line)) { lines.push(line); return; }
        line = line.replace(/^[・▪]\s*/, '');
        if (line) lines.push('■ ' + line);
      });
    } else if (key === 'A' || key === 'P') {
      content.split('\n').forEach(function (line) {
        line = line.trim().replace(/^[・▪]\s*/, '');
        if (line) lines.push('■ ' + line);
      });
    } else if (key === '処置') {
      content.split('\n').forEach(function (line) {
        line = line.trim();
        if (!line) return;
        var wasBulleted = /^[・▪■]/.test(line);
        line = line.replace(/^[・▪■]\s*/, '');
        // @金額を含む行と元々バレット付きの行のみ「・」を付ける。
        // 混合調剤の成分列記・調剤指示などの続き行はバレットなし
        // （ハロペブリッジのパーサーが明細行と誤認して誤請求するのを防ぐ）
        if (wasBulleted || /[@＠]/.test(line)) lines.push('・' + line);
        else lines.push(line);
      });
    } else if (key === 'MEMO') {
      return content.trim();
    }

    return lines.join('\n').replace(/^\n+/, '');
  },

  // 1セクション分をコピー用に整形（[見出し]付き。Sは日付行も付ける）
  formatSectionCopy: function (soapText, key, dateObj) {
    var sections = this.parseSections(soapText);
    var content = key === '処置' ? sections['処置'] : sections[key];
    var body = this.formatSectionForStock(key, content || '');
    if (!body.trim()) return '';
    var header = key === '処置' ? '[処置・処方・費用]' : '[' + key + ']';
    var out = header + '\n' + body;
    if (key === 'S' && dateObj) {
      out = this.stockDateLine(dateObj) + '\n\n' + out;
    }
    return out;
  },

  // Stock用プレーンテキストコピー（Stock貼り付け専用書式）
  formatForStock: function (soapText, dateStr) {
    var sections = this.parseSections(soapText);
    var self = this;
    var lines = [];

    // 日付ヘッダ
    if (dateStr) {
      lines.push('[' + dateStr.replace(/（.*）/, '') + ']' + (dateStr.match(/（.*）/) || [''])[0]);
    }

    [
      { key: 'S',    header: '[S]' },
      { key: 'O',    header: '[O]' },
      { key: 'A',    header: '[A]' },
      { key: 'P',    header: '[P]' },
      { key: '処置', header: '[処置・処方・費用]' },
      { key: 'MEMO', header: '[MEMO]' }
    ].forEach(function (sec) {
      lines.push('', sec.header);
      var content = sec.key === '処置' ? sections['処置'] : sections[sec.key];
      var body = self.formatSectionForStock(sec.key, content || '');
      if (body) lines.push(body);
    });

    return lines.join('\n');
  },

  // ─── Stockリッチテキスト(HTML)生成 ────────────────────────
  // Stockのエディタは独自実装で、h1/h2/table等の一般的なHTMLは貼り付けで
  // 受け付けない。エディタ内部と同じ語彙のみを使う:
  //   見出し: <span style="font-weight: bold; font-size: x-large;">
  //   区切り線: <hr> / 箇条書き(■): <ul><li> / 行: <div> / 空行: <div><br></div>

  _escapeHtml: function (s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  },

  _stockHeadingBig: function (text) {
    return '<div><span style="font-weight: bold; font-size: x-large;">' + this._escapeHtml(text) + '</span></div>';
  },

  _stockHeadingBold: function (text) {
    return '<div><b>' + this._escapeHtml(text) + '</b></div>';
  },

  // プレーンテキストのStock書式をHTMLに変換
  // （■行→<li>、空行→<div><br></div>、その他→<div>）
  _stockHtmlFromPlain: function (plainBody) {
    var self = this;
    var html = [];
    var bulletBuf = [];
    function flush() {
      if (bulletBuf.length) {
        html.push('<div><ul>' + bulletBuf.map(function (t) { return '<li>' + t + '</li>'; }).join('') + '</ul></div>');
        bulletBuf = [];
      }
    }
    plainBody.split('\n').forEach(function (line) {
      if (/^■ /.test(line)) { bulletBuf.push(self._escapeHtml(line.slice(2))); return; }
      flush();
      if (!line.trim()) { html.push('<div><br></div>'); return; }
      html.push('<div>' + self._escapeHtml(line) + '</div>');
    });
    flush();
    return html.join('');
  },

  _stockSectionHtml: function (key, body) {
    var html = [];
    if (key === '処置')      html.push(this._stockHeadingBold('[処置・処方・費用]'));
    else if (key === 'MEMO') html.push(this._stockHeadingBold('[MEMO]'));
    else                     html.push(this._stockHeadingBig('[' + key + ']'));
    if (body) html.push(this._stockHtmlFromPlain(body));
    html.push('<div><hr></div>');
    return html.join('');
  },

  // 1セクション分のリッチテキストコピー用HTML（Sは日付見出し付き）
  formatSectionCopyHtml: function (soapText, key, dateObj) {
    var sections = this.parseSections(soapText);
    var content = key === '処置' ? sections['処置'] : sections[key];
    var body = this.formatSectionForStock(key, content || '');
    if (!body.trim()) return '';
    var html = [];
    if (key === 'S' && dateObj) {
      html.push(this._stockHeadingBig(this.stockDateLine(dateObj)));
      html.push('<div><hr></div>');
    }
    html.push(this._stockSectionHtml(key, body));
    return html.join('');
  },

  // カルテ全体のリッチテキストコピー用HTML
  formatForStockHtml: function (soapText, dateObj) {
    var sections = this.parseSections(soapText);
    var self = this;
    var html = [];
    if (dateObj) {
      html.push(this._stockHeadingBig(this.stockDateLine(dateObj)));
      html.push('<div><hr></div>');
    }
    ['S', 'O', 'A', 'P', '処置', 'MEMO'].forEach(function (key) {
      var content = key === '処置' ? sections['処置'] : sections[key];
      var body = self.formatSectionForStock(key, content || '');
      html.push(self._stockSectionHtml(key, body));
    });
    return html.join('');
  }
};

// LLMがJSON内の soap_text / full_log を文字列ではなく配列やオブジェクトで
// 返すことがあり、そのまま .replace() 等を呼ぶと
// 「text.replace is not a function」で処理が止まる。
// どんな値でも安全にテキストへ変換するヘルパー。
function coerceToText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(coerceToText).filter(Boolean).join('\n');
  if (typeof v === 'object') {
    // { "S": "...", "O": "..." } 形式 → "[S]\n..." 形式に変換
    return Object.keys(v).map(function (k) {
      var body = coerceToText(v[k]);
      var header = /^\[.*\]$/.test(k) ? k : '[' + k + ']';
      return header + '\n' + body;
    }).join('\n\n');
  }
  return String(v);
}

// リッチテキスト(HTML+プレーン)をクリップボードへ。
// HTML非対応環境ではプレーンテキストにフォールバック
function copyRichText(html, plain) {
  if (navigator.clipboard && window.ClipboardItem) {
    var item = new ClipboardItem({
      'text/html':  new Blob([html],  { type: 'text/html' }),
      'text/plain': new Blob([plain], { type: 'text/plain' })
    });
    return navigator.clipboard.write([item]).catch(function () {
      return navigator.clipboard.writeText(plain);
    });
  }
  return navigator.clipboard.writeText(plain);
}


// ─── Mic selection ───────────────────────────────────────────
// 接続中のマイクを列挙してプルダウンで選択できるようにする。
// 選択は localStorage（vss_mic_device_id）に保存し、次回以降も使う。
// 注意: マイク権限を一度も許可していない状態では label が空で返るため、
// その場合は録音開始（権限許可）後に再列挙して名前を埋める。
var Mic = {
  populate: async function () {
    var sel = document.getElementById('micSelect');
    if (!sel || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    var devices;
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (e) {
      console.warn('[VSS] マイク一覧の取得に失敗:', e);
      return;
    }
    var mics = devices.filter(function (d) {
      return d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications';
    });
    var saved = Settings.get('mic_device_id') || '';
    sel.innerHTML = '';
    var defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = '既定のマイク（OSの設定に従う）';
    sel.appendChild(defOpt);
    mics.forEach(function (d, i) {
      var opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || ('マイク ' + (i + 1) + '（録音開始後に名前が表示されます）');
      sel.appendChild(opt);
    });
    // 保存済みデバイスが現存すれば選択状態を復元（外された場合は既定に戻す）
    if (saved && mics.some(function (d) { return d.deviceId === saved; })) {
      sel.value = saved;
    } else {
      sel.value = '';
    }
  },

  // 選択マイクでストリーム取得。見つからない場合は既定のマイクにフォールバック
  getStream: async function () {
    var id = Settings.get('mic_device_id');
    if (id) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: id } } });
      } catch (e) {
        if (e.name === 'OverconstrainedError' || e.name === 'NotFoundError') {
          console.warn('[VSS] 選択マイクが見つからないため既定のマイクを使用:', e.name);
          UI.toast('選択したマイクが見つからないため、既定のマイクで録音します', 'error');
          Settings.set('mic_device_id', '');
          Mic.populate();
        } else {
          throw e;
        }
      }
    }
    return await navigator.mediaDevices.getUserMedia({ audio: true });
  },

  bind: function () {
    var sel = document.getElementById('micSelect');
    if (sel) {
      sel.addEventListener('change', function () {
        Settings.set('mic_device_id', sel.value);
        if (State.recState !== 'idle') {
          UI.toast('マイクの変更は次回の録音開始から適用されます', 'error');
        }
      });
    }
    // マイクの抜き差しを検知して一覧を更新
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', function () { Mic.populate(); });
    }
    this.populate();
  }
};


// ─── Recording ───────────────────────────────────────────────
// v4: 無音のところで区切って小さな区間（チャンク）にする。
// - 区間ごとに文字起こしするので、区間の開始時刻を会話ログに出せる（時刻から音声を聞き直せる）
// - 話の途中で切れにくい（無音を待って区切る）。ただし最長 CHUNK_MAX_MS で強制的に区切る
// - 録音時計は一時停止中を数えない
var CHUNK_MIN_MS = 8000;               // これより短い区間では区切らない
var CHUNK_MAX_MS = 60000;              // 無音が来なくてもこの長さで区切る
var CHUNK_SPLIT_SILENCE_MS = 800;      // この長さの無音が続いたら区切る
var SILENCE_PEAK_THRESHOLD = 0.02;     // これ未満のピークは無音とみなす（フルスケール比）
var SILENCE_WARN_MS = 8000;            // 連続無音がこの時間を超えたら録音中に警告表示

var Recording = {
  _levelTimer: null,
  _audioCtx: null,
  _analyser: null,
  _silentMs: 0,
  _workletActive: false,
  _runStartedAt: 0,     // 現在の録音（再開以降）が始まった時刻 performance.now()
  _clockBaseMs: 0,      // 一時停止までに録音した長さ

  // 録音時計（一時停止中は進まない）
  clockMs: function () {
    if (this._runStartedAt) {
      return this._clockBaseMs + (performance.now() - this._runStartedAt);
    }
    return this._clockBaseMs;
  },

  start: function (stream, take) {
    State.audioSegments = [];
    State.mediaStream   = stream;
    State.timerSeconds  = 0;
    State.maxAudioLevel = 0;
    State.levelMeterActive = false;
    State.currentChunkPeak = 0;
    State.take = take || 1;
    this._clockBaseMs = 0;
    this._runStartedAt = performance.now();
    this._startRecorder(stream);
    this._startTimer();
    this._startLevelMeter(stream);
  },

  // マイク入力レベルの監視:
  // - 録音中にレベルバーと使用マイク名を表示
  // - 連続無音が続いたら警告（マイク選択ミス・OS権限の問題を録音中に気付けるように）
  // - 無音のところで区間を区切る
  // - セッション全体のピークを State.maxAudioLevel に記録し、停止時の無音ガードに使う
  _startLevelMeter: function (stream) {
    this._stopLevelMeter();
    var micEl = document.getElementById('recMicName');
    var track = stream.getAudioTracks && stream.getAudioTracks()[0];
    if (micEl) micEl.textContent = track ? '🎙 ' + (track.label || '不明なマイク') : '';
    var self = this;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      this._audioCtx = new AC();
      var src = this._audioCtx.createMediaStreamSource(stream);
      this._analyser = this._audioCtx.createAnalyser();
      this._analyser.fftSize = 1024;
      src.connect(this._analyser);
    } catch (e) {
      // レベルメーターが使えない場合は無音で区切れないので、一定時間ごとに区切る
      console.warn('[VSS] レベルメーター初期化失敗:', e);
      this._audioCtx = null;
      this._analyser = null;
      this._levelTimer = setInterval(function () { self._maybeSplit(false); }, 1000);
      return;
    }
    State.levelMeterActive = true;
    this._silentMs = 0;
    this._workletActive = false;
    // 画面側の簡易計測（AudioWorklet が使えるまで、または使えない環境での予備）
    var data = new Uint8Array(this._analyser.fftSize);
    this._levelTimer = setInterval(function () {
      if (!self._analyser || self._workletActive) return;
      self._analyser.getByteTimeDomainData(data);
      var peak = 0;
      for (var i = 0; i < data.length; i++) {
        var v = Math.abs(data[i] - 128) / 128;
        if (v > peak) peak = v;
      }
      self._onLevel(peak, 100);
    }, 100);
    // 本番の計測: 音声処理スレッドで全サンプルを見る（ウィンドウが裏に回っても間引かれない）
    var ctx = this._audioCtx;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      ctx.audioWorklet.addModule('src/level-worklet.js').then(function () {
        if (self._audioCtx !== ctx) return; // 待っている間に停止・再開された
        var node = new AudioWorkletNode(ctx, 'vss-level', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
        node.port.onmessage = function (ev) {
          if (self._audioCtx !== ctx) return;
          self._onLevel(ev.data.peak, ev.data.ms);
        };
        src.connect(node);
        node.connect(ctx.destination); // 出力は無音。つながっていないと処理されないため
        self._workletActive = true;
      }).catch(function (e) {
        console.warn('[VSS] AudioWorklet 初期化失敗（画面側の計測で続行）:', e);
      });
    }
  },

  // レベル計測1回分（peak: その間の最大振幅 0〜1、ms: その長さ）
  _onLevel: function (peak, ms) {
    if (peak > State.maxAudioLevel) State.maxAudioLevel = peak;
    if (peak > State.currentChunkPeak) State.currentChunkPeak = peak;
    var bar = document.getElementById('recLevelBar');
    if (bar) bar.style.width = Math.min(100, Math.round(peak * 140)) + '%';
    this._silentMs = (peak < SILENCE_PEAK_THRESHOLD) ? this._silentMs + ms : 0;
    var warn = document.getElementById('recSilenceWarn');
    if (warn) warn.classList.toggle('active', this._silentMs >= SILENCE_WARN_MS);
    this._maybeSplit(this._silentMs >= CHUNK_SPLIT_SILENCE_MS);
  },

  // 区間の長さと無音の状態を見て、区切るかどうか決める
  _maybeSplit: function (inSilence) {
    var mr = State.mediaRecorder;
    if (!mr || mr.state !== 'recording' || State.recState !== 'recording') return;
    var len = this.clockMs() - State.chunkStartMs;
    if ((inSilence && len >= CHUNK_MIN_MS) || len >= CHUNK_MAX_MS) this._split();
  },

  _split: function () {
    var self = this;
    var mr = State.mediaRecorder;
    var stream = State.mediaStream;
    if (!mr || mr.state !== 'recording' || !stream) return;
    var origOnStop = mr.onstop;
    mr.onstop = function () {
      if (origOnStop) origOnStop();
      if (State.recState === 'recording') self._startRecorder(stream);
    };
    mr.stop();
  },

  _stopLevelMeter: function () {
    if (this._levelTimer) { clearInterval(this._levelTimer); this._levelTimer = null; }
    if (this._audioCtx) { try { this._audioCtx.close(); } catch (e) {} }
    this._audioCtx = null;
    this._analyser = null;
    this._workletActive = false;
    this._silentMs = 0;
    var bar = document.getElementById('recLevelBar');
    if (bar) bar.style.width = '0%';
    var warn = document.getElementById('recSilenceWarn');
    if (warn) warn.classList.remove('active');
  },

  _startRecorder: function (stream) {
    var self = this;
    var chunks = [];
    var mime = (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/webm;codecs=opus'))
      ? 'audio/webm;codecs=opus' : 'audio/webm';
    var mr = new MediaRecorder(stream, { mimeType: mime });
    var startMs = this.clockMs();
    State.chunkStartMs = startMs;
    mr.ondataavailable = function (e) { if (e.data.size > 0) chunks.push(e.data); };
    mr.onstop = function () {
      var blob = new Blob(chunks, { type: 'audio/webm' });
      var endMs = self.clockMs();
      State.audioSegments.push({
        blob: blob,
        start: startMs / 1000,
        end: Math.max(endMs, startMs + 100) / 1000,
        peak: State.levelMeterActive ? State.currentChunkPeak : 1,
        take: State.take || 1
      });
      State.currentChunkPeak = 0;
    };
    mr.start(1000);
    State.mediaRecorder = mr;
  },

  pause: function () {
    this._stopLevelMeter();
    if (State.mediaRecorder && State.mediaRecorder.state === 'recording') {
      State.mediaRecorder.stop();
    }
    this._clockBaseMs = this.clockMs();
    this._runStartedAt = 0;
    clearInterval(State.timerInterval);
    State.timerInterval = null;
  },

  resume: function () {
    if (State.mediaStream) {
      this._runStartedAt = performance.now();
      this._startRecorder(State.mediaStream);
      this._startTimer();
      this._startLevelMeter(State.mediaStream);
    }
  },

  // 戻り値: 区間の配列 [{ blob, start, end, peak, take }]（start/end は秒、録音時計基準）
  stop: function () {
    var self = this;
    return new Promise(function (resolve) {
      self._stopLevelMeter();
      clearInterval(State.timerInterval);
      State.timerInterval = null;
      // 時計を止めてから最後の区間を閉じる（最後の区間の終了時刻を正しくするため）
      self._clockBaseMs = self.clockMs();
      self._runStartedAt = 0;

      function finalize() {
        setTimeout(function () {
          var segments = State.audioSegments.slice();
          if (State.mediaStream) {
            State.mediaStream.getTracks().forEach(function (t) { t.stop(); });
          }
          resolve(segments);
        }, 300);
      }

      if (State.mediaRecorder && State.mediaRecorder.state === 'recording') {
        var origOnStop = State.mediaRecorder.onstop;
        State.mediaRecorder.onstop = function () {
          if (origOnStop) origOnStop();
          finalize();
        };
        State.mediaRecorder.stop();
      } else {
        finalize();
      }
    });
  },

  _startTimer: function () {
    var self = this;
    State.timerInterval = setInterval(function () {
      State.timerSeconds = Math.floor(self.clockMs() / 1000);
      var m = Math.floor(State.timerSeconds / 60);
      var s = State.timerSeconds % 60;
      var el = document.getElementById('recTimer');
      if (el) el.textContent = String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
    }, 500);
  }
};


// ─── LLM統一呼び出し ─────────────────────────────────────────
var CLAUDE_MODELS = { 'claude-opus-5-5': 'Claude Opus 5.5', 'claude-sonnet-5-5': 'Claude Sonnet 5.5' };
function claudeModel() {
  var m = Settings.get('claude_model');
  return CLAUDE_MODELS[m] ? m : 'claude-opus-5-5';
}

// Anthropic Messages API をブラウザから直接呼ぶ。
// - 安全上の理由で断られた場合に別モデルで答え直す server-side fallback を付ける。
//   この機能が使えないと返された場合だけ、付けずに送り直す。
async function callAnthropic(body, timeoutMs) {
  var key = Settings.get('anthropic_key');
  if (!key) throw new Error('Anthropic APIキーが設定されていません');
  async function send(withFallback) {
    var headers = {
      'Content-Type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2026-10-21',
      'anthropic-dangerous-direct-browser-access': 'true'
    };
    var b = Object.assign({}, body);
    if (withFallback) {
      headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
      b.fallbacks = 'default';
    }
    var res;
    try {
      res = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
        method: 'POST', headers: headers, body: JSON.stringify(b)
      }, timeoutMs || 180000);
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('Claude: リクエストがタイムアウトまたはキャンセルされました。');
      throw e;
    }
    var data = await res.json().catch(function () { return {}; });
    return { ok: res.ok, status: res.status, data: data };
  }
  var r = await send(true);
  if (!r.ok && r.data && r.data.error && /fallback|anthropic-beta|beta/i.test(r.data.error.message || '')) {
    console.warn('[VSS] fallbacks 指定なしで再送:', r.data.error.message);
    r = await send(false);
  }
  var data = r.data || {};
  if (!r.ok || data.error) throw new Error('Claude: ' + ((data.error && data.error.message) || ('HTTP ' + r.status)));
  if (data.stop_reason === 'refusal') throw new Error('Claude: 安全上の判定で応答が得られませんでした。もう一度お試しいただくか、設定でOpenAIに切り替えてください。');
  if (data.stop_reason === 'max_tokens') throw new Error('Claude: 出力が長すぎて途中で切れました。録音を分けて作成してください。');
  var text = (data.content || []).filter(function (b) { return b && b.type === 'text' && typeof b.text === 'string'; })
    .map(function (b) { return b.text; }).join('');
  if (!text) throw new Error('Claude からの応答が不正です');
  return text;
}

async function callOpenAIChat(body) {
  var apiKey = Settings.get('api_key');
  if (!apiKey) throw new Error('OpenAI APIキーが設定されていません');
  var res;
  try {
    res = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify(body)
    }, 180000);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('GPT: リクエストがタイムアウトまたはキャンセルされました。');
    throw e;
  }
  var data = await res.json().catch(function () { return {}; });
  if (data.error) throw new Error('GPT: ' + (data.error.message || JSON.stringify(data.error)));
  if (!data.choices || !data.choices[0]) throw new Error('GPTからの応答が不正です');
  var msg = data.choices[0].message || {};
  if (msg.refusal) throw new Error('GPT: 応答を拒否されました（' + msg.refusal + '）');
  return coerceToText(msg.content).trim();
}

function stripFence(t) { return String(t || '').trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, ''); }

// 自由形式のテキスト応答（ご家族向け要約・AIチェックなど従来機能用）
async function callLLM(systemPrompt, userContent) {
  var provider = Settings.get('llm_provider') || 'openai';
  if (provider === 'claude') {
    return stripFence(await callAnthropic({
      model: claudeModel(),
      max_tokens: 16000,
      system: systemPrompt,
      messages: [{ role: 'user', content: userContent }]
    }));
  }
  return stripFence(await callOpenAIChat({
    model: 'gpt-4.1-mini',
    messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }]
  }));
}

// JSONスキーマに沿った応答を強制して受け取る（v4のカルテ抽出用）
async function callLLMJson(systemPrompt, userContent, schema) {
  var provider = Settings.get('llm_provider') || 'openai';
  var text;
  if (provider === 'claude') {
    text = await callAnthropic({
      model: claudeModel(),
      max_tokens: 16000,
      system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: userContent }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: schema } }
    });
  } else {
    text = await callOpenAIChat({
      model: 'gpt-4.1-mini',
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }],
      response_format: { type: 'json_schema', json_schema: { name: 'karte_extraction', strict: true, schema: schema } }
    });
  }
  try { return JSON.parse(stripFence(text)); }
  catch (e) { throw new Error('AIの応答をJSONとして読めませんでした: ' + e.message); }
}

// ─── 接続テスト ──────────────────────────────────────────────
// 実際の診察と同じ送り方（音声認識のモデル・用語リスト、カルテ作成のモデル・JSON形式）で
// ごく短いデータを送り、キーとモデルが受け付けられるかを確かめる。
var ConnTest = {
  // 1秒・16kHz・小さな音のWAV（無音だと送る意味が薄いので弱い音を入れる）
  testWav: function () {
    var rate = 16000, n = rate, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    function str(o, t) { for (var i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); }
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    for (var i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 1500), true);
    return new Blob([buf], { type: 'audio/wav' });
  },

  run: async function (el) {
    var lines = [];
    function show() { if (el) el.textContent = lines.join('\n'); }
    lines.push('確認中…'); show();
    lines = [];

    // 1) 音声認識
    var sttModel = Settings.get('stt_model') || 'gpt-transcribe';
    if (!Settings.get('api_key')) {
      lines.push('❌ 音声認識: OpenAI APIキーが入っていません');
    } else {
      try {
        var r = await VSS.stt.transcribeAll([{ blob: ConnTest.testWav(), start: 0, end: 1 }], {
          apiKey: Settings.get('api_key'), model: sttModel,
          customDict: Settings.get('custom_dict'), fetchFn: fetchWithTimeout, concurrency: 1
        });
        lines.push('✅ 音声認識: ' + r.model + (r.keywords ? '（用語リストあり）' : '（用語リストなし）') + ' で受け付けられました');
        r.warnings.forEach(function (w) { lines.push('⚠️ ' + w); });
      } catch (e) {
        lines.push('❌ 音声認識: ' + e.message);
      }
    }
    show();

    // 2) カルテ作成
    var provider = Settings.get('llm_provider') || 'openai';
    var label = provider === 'claude' ? (CLAUDE_MODELS[claudeModel()] || claudeModel()) : 'GPT-4.1-mini';
    try {
      var out = await callLLMJson('接続テストです。指示どおりのJSONだけを返してください。', '"ok" に「OK」と入れて返してください。', {
        type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'string' } }
      });
      lines.push((out && typeof out.ok === 'string' ? '✅' : '⚠️') + ' カルテ作成: ' + label + ' で受け付けられました');
    } catch (e) {
      lines.push('❌ カルテ作成（' + label + '）: ' + e.message);
    }
    show();
  }
};

// ─── AI ──────────────────────────────────────────────────────
// v4 では文字起こし・カルテ抽出は src/stt.js, src/pipeline.js が担当。
// ここには従来のAIチェックとご家族向け要約だけを残す。
var AI = {
  // Step 3: カルテ校閲 — 誤変換・ミスの指摘
  // 会話ログ(音声認識の生出力)と生成カルテを突き合わせてチェックする
  reviewKarte: async function (fullLog, soapText, patientInfo) {
    var sys = 'あなたは獣医療カルテの校閲者です。音声認識の生ログと、そこから生成されたカルテを比較し、問題のある箇所を指摘してください。\n\n'
      + '# チェック観点\n'
      + '1. 誤変換の疑い: 音声認識特有の誤変換がカルテに残っていないか（例: 僧帽便→僧帽弁、虚勢→去勢、感想→肝臓、暴行→膀胱、採決→採血、天敵→点滴、真っすい→麻酔）。文脈的に不自然な単語も疑うこと。\n'
      + '2. 数値の疑義: 体重・体温・投薬量・日数・金額が動物種や文脈として妥当か（例: ウサギでBW:13kgは1.3kgの誤認識の疑い、手術時間3分は30分の誤認識の疑い）。会話ログとカルテで数値が食い違っていないか。\n'
      + '3. 根拠のない記載: カルテに書かれているが会話ログに根拠が見つからない内容（AIの創作・推測の疑い）。特に、会話に出ていないワクチン名・薬剤名・検査名の羅列は音声認識辞書の混入の疑いが高い。\n'
      + '4. 重要な記載漏れ: 会話ログで明確に言及された処置・処方・数値・次回予定などがカルテから抜けていないか。\n'
      + '5. 取り違え: 左右・部位・薬品名・投与経路などの取り違えの疑い。\n'
      + '6. 振り分けミス: 体重・体温などの測定値が[S]に書かれていないか（正しくは[O]）。投薬・点滴の継続/変更など今後の方針が[S]に書かれていないか（正しくは[P]）。\n\n'
      + '# ルール\n'
      + '- 出力はJSON形式 { "issues": [ { "type": "誤変換|数値|根拠なし|記載漏れ|取り違え|振り分けミス", "severity": "high|medium|low", "location": "[S]等のセクション名", "text": "カルテ内の該当箇所（原文のまま短く）", "issue": "何が問題か（簡潔に）", "suggestion": "修正案" } ] }\n'
      + '- 確信が持てなくても疑わしければ挙げること（severityをlowにする）。\n'
      + '- 問題がなければ空配列 { "issues": [] } を返すこと。無理に指摘をひねり出さない。\n'
      + '- 指摘は重要度順に最大10件まで。\n'
      + '- 記載漏れの場合は "text" に会話ログ側の該当発言を入れること。\n'
      + (patientInfo ? '\n【対象患者】' + patientInfo + '\n' : '');

    var user = '【音声認識の生ログ】\n' + fullLog + '\n\n【生成されたカルテ】\n' + soapText;
    var result = await callLLM(sys, user);
    var cleaned = result.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
    var parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      var jsonMatch = cleaned.match(/\{[\s\S]*"issues"[\s\S]*\}/);
      if (jsonMatch) {
        try { parsed = JSON.parse(jsonMatch[0]); } catch (e2) { parsed = null; }
      }
    }
    if (!parsed || !Array.isArray(parsed.issues)) {
      throw new Error('チェック結果の解析に失敗しました');
    }
    return parsed.issues.slice(0, 10);
  },

  // Family summary
  generateFamilySummary: async function (soapText) {
    var sys = 'あなたはご家族に病状をわかりやすく説明する獣医師アシスタントです。\n'
      + '以下のSOAPカルテをもとに、ご家族に手渡せる「診察のご報告」文書を作成してください。\n\n'
      + '# ルール\n'
      + '- 小学校高学年でも理解できる平易な日本語で書くこと\n'
      + '- 専門用語は使わず日常語に置き換えること\n'
      + '- どうしても専門用語が必要な場合は直後に（）で解説を添えること\n'
      + '  例：「僧帽弁閉鎖不全症（心臓の弁がうまく閉じなくなる病気）」\n'
      + '  例：「皮下輸液（皮膚の下に点滴液を注入する処置）」\n'
      + '- 「です・ます」調の丁寧な文体\n'
      + '- 不安を煽らず、温かく前向きなトーン\n'
      + '- A4一枚に収まる分量（450〜650字）\n'
      + '- 情報がない見出しは省略してよい\n\n'
      + '# 出力形式\n'
      + '## 今日の診察について\n（来院のきっかけ・主訴を平易に）\n\n'
      + '## 診察でわかったこと\n（所見・診断を平易に）\n\n'
      + '## 治療・お薬について\n（処置・処方を平易に。薬の飲ませ方も含める）\n\n'
      + '## ご自宅でのお願い\n（注意事項・日常ケア）\n\n'
      + '## 次回の診察\n（再診・予約情報）';

    return await callLLM(sys, soapText);
  }
};


// ─── UI helpers ──────────────────────────────────────────────
var UI = {
  toast: function (msg, type) {
    var el = document.getElementById('toast');
    el.textContent = msg;
    el.className = type || 'info';
    el.style.display = 'block';
    clearTimeout(UI._toastTimer);
    UI._toastTimer = setTimeout(function () { el.style.display = 'none'; }, 3000);
  },

  showModal: function (which) {
    var overlay = document.getElementById('modalOverlay');
    overlay.classList.add('active');
    ['settingsModal', 'familySummaryModal', 'fixNoteModal'].forEach(function (id) {
      document.getElementById(id).style.display = id === which ? 'block' : 'none';
    });
  },

  hideModal: function () {
    document.getElementById('modalOverlay').classList.remove('active');
  },

  setProcessing: function (msg) {
    var el = document.getElementById('processingStatus');
    if (msg) {
      el.innerHTML = '⚙️ ' + msg + ' <button id="cancelProcessBtn" style="margin-left:10px;padding:3px 10px;font-size:11px;border:1px solid #e74c3c;border-radius:4px;background:#fff;color:#e74c3c;cursor:pointer;font-weight:bold;">キャンセル</button>';
      el.classList.add('active');
      document.getElementById('cancelProcessBtn').onclick = function () {
        cancelCurrentRequest();
        UI.setProcessing(null);
        UI.toast('処理をキャンセルしました', 'info');
      };
    } else {
      el.classList.remove('active');
      el.textContent = '';
    }
  },

  setRecordingState: function (state) {
    var startBtn   = document.getElementById('recStartBtn');
    var pauseBtn   = document.getElementById('recPauseBtn');
    var resumeBtn  = document.getElementById('recResumeBtn');
    var stopBtn    = document.getElementById('recStopBtn');
    var recStatus  = document.getElementById('recordingStatus');
    var pausedSt   = document.getElementById('recPausedStatus');

    startBtn.style.display  = state === 'idle'    ? 'block'  : 'none';
    pauseBtn.style.display  = state === 'recording' ? 'block' : 'none';
    resumeBtn.style.display = state === 'paused'  ? 'block'  : 'none';
    stopBtn.style.display   = state !== 'idle'    ? 'block'  : 'none';
    recStatus.classList.toggle('active', state === 'recording');
    pausedSt.classList.toggle('active',  state === 'paused');
    if (state === 'idle') document.getElementById('recTimer').textContent = '00:00';
  }
};


// ─── 変換の修正メモ（Claude Codeへの修正指示をためて一括コピー）───
// アプリの挙動改善のためのメモであり患者データではないため localStorage に保存する。
var FixNotes = {
  _key: 'vss_fix_notes',

  load: function () {
    try { return JSON.parse(localStorage.getItem(this._key) || '[]'); }
    catch (e) { return []; }
  },
  _save: function (notes) { localStorage.setItem(this._key, JSON.stringify(notes)); },

  add: function (text) {
    text = (text || '').trim();
    if (!text) return;
    var notes = this.load();
    notes.push({ text: text, date: new Date().toISOString() });
    this._save(notes);
    this.render();
  },

  remove: function (idx) {
    var notes = this.load();
    notes.splice(idx, 1);
    this._save(notes);
    this.render();
  },

  clear: function () {
    this._save([]);
    this.render();
  },

  _fmtDate: function (iso) {
    var d = new Date(iso);
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  },

  render: function () {
    var notes = this.load();
    var listEl = document.getElementById('fixNoteList');
    if (listEl) {
      var self = this;
      listEl.innerHTML = notes.length
        ? notes.map(function (n, i) {
            return '<div class="fix-note-item">'
              + '<span class="fix-note-date">' + self._fmtDate(n.date) + '</span>'
              + '<span class="fix-note-text">' + SOAP._escapeHtml(n.text) + '</span>'
              + '<button class="fix-note-del" data-idx="' + i + '" title="削除">✕</button>'
              + '</div>';
          }).join('')
        : '<div class="fix-note-empty">まだメモがありません</div>';
    }
    var badge = document.getElementById('fixNoteBadge');
    if (badge) {
      badge.textContent = notes.length;
      badge.style.display = notes.length ? 'inline-block' : 'none';
    }
  },

  // Claude Codeにそのまま貼り付けられる修正依頼プロンプトを組み立てる
  buildPrompt: function () {
    var notes = this.load();
    if (!notes.length) return '';
    var self = this;
    var lines = notes.map(function (n, i) {
      return (i + 1) + '. [' + self._fmtDate(n.date) + '] ' + n.text;
    });
    return '# Vets SOAP Scribe 修正依頼（誤変換・不具合の改善）\n\n'
      + 'この獣医療カルテ作成アプリ「Vets SOAP Scribe」（フォルダ内の app.js が本体。'
      + '音声を文字起こしし、SOAP形式のカルテを自動生成するプロンプトが実装されています）で、'
      + '実際の使用中に以下の誤変換・不具合が見つかりました。修正してください。\n\n'
      + '該当箇所は app.js 内のカルテ生成プロンプト（誤変換補正リストや動物種別の特化指示、'
      + 'AIチェックのルールなど）にあることが多いです。同様の誤変換が繰り返し起きないよう、'
      + 'できるだけ一般化したルールとして追加してください。\n\n'
      + '## 修正依頼一覧\n'
      + lines.join('\n') + '\n';
  }
};


// ─── Session（メモリ内のみ・ウィンドウを閉じると消える）───────
var Session = {
  kartes: [],   // { id, soap, fullText, mode, date(Date), patientInfo, copied }
  _nextId: 1,

  add: function (data) {
    var karte = {
      id: this._nextId++,
      soap: data.soap,
      fullText: data.fullText,
      mode: data.mode,
      date: new Date(),
      patientInfo: data.patientInfo || '',
      copied: false,
      transcript: data.transcript || null,   // { segments, corrections }
      extraction: data.extraction || null,
      audio: data.audio || [],                // 区間ごとの音声（メモリ内のみ）
      generatedSoap: data.generatedSoap || data.soap,
      takes: data.takes || 1
    };
    this.kartes.unshift(karte);

    var list = document.getElementById('sessionList');
    var noVisits = list.querySelector('.no-visits');
    if (noVisits) noVisits.remove();
    list.insertAdjacentHTML('afterbegin', this._cardHtml(karte));
    return karte;
  },

  // 追記録音で作り直したカルテを差し替える
  update: function (id, data) {
    var k = this.get(id);
    if (!k) return this.add(data);
    ['soap','fullText','transcript','extraction','audio','generatedSoap','takes'].forEach(function (f) {
      if (data[f] !== undefined) k[f] = data[f];
    });
    k.copied = false;
    var card = document.querySelector('.visit-card[data-karte-id="' + k.id + '"]');
    if (card) card.outerHTML = this._cardHtml(k);
    return k;
  },

  get: function (id) {
    id = Number(id);
    return this.kartes.find(function (k) { return k.id === id; }) || null;
  },

  markCopied: function (id) {
    var k = this.get(id);
    if (k) k.copied = true;
  },

  remove: function (id) {
    id = Number(id);
    this.kartes = this.kartes.filter(function (k) { return k.id !== id; });
    var card = document.querySelector('.visit-card[data-karte-id="' + id + '"]');
    if (card) card.remove();
    if (!this.kartes.length) {
      document.getElementById('sessionList').innerHTML = '<div class="no-visits">まだありません</div>';
    }
  },

  hasUncopied: function () {
    return this.kartes.some(function (k) { return !k.copied; });
  },

  _cardHtml: function (k) {
    var esc = function (s) { return SOAP._escapeHtml(s || ''); };
    var d = k.date;
    var days = ['日','月','火','水','木','金','土'];
    var timeStr = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
    var dateStr = (d.getMonth()+1) + '月' + d.getDate() + '日（' + days[d.getDay()] + '）' + timeStr;
    var tpl = (window.VSS && VSS.templates && VSS.templates.TEMPLATES[k.mode]) || null;
    var modeBadge = '<span class="visit-mode-badge ' + (k.mode === 'interview' ? 'interview' : 'soap') + '">'
      + esc(tpl ? tpl.label : k.mode) + (k.takes > 1 ? '（追記' + (k.takes - 1) + '）' : '') + '</span>';
    var preview = k.patientInfo
      || (k.soap.split('\n').find(function (l) { return /主訴：/.test(l); }) || '').replace(/主訴：/, '')
      || '';
    return '<div class="visit-card" data-karte-id="' + k.id + '">'
      + '<div class="visit-card-header">'
      + '<span class="visit-date">' + dateStr + '</span>'
      + modeBadge
      + '<span class="visit-preview">' + esc(preview.trim()) + '</span>'
      + '<span class="visit-toggle">▼</span>'
      + '</div>'
      + '<div class="visit-card-body">'
      + '<div class="section-copy-btns">'
      + ['S','O','A','P','処置','MEMO'].map(function (s) {
        return '<button class="section-copy-btn" data-section="' + s + '">' + s + '</button>';
      }).join('')
      + '</div>'
      + '<label class="result-label">カルテ (SOAP)</label>'
      + '<textarea class="visit-soap-text">' + esc(k.soap) + '</textarea>'
      + '<label class="result-label mt-8">会話ログ</label>'
      + '<textarea class="visit-full-text" readonly>' + esc(k.fullText) + '</textarea>'
      + '<div class="visit-actions">'
      + '<button class="btn-sm btn-modal primary visit-copy-all-btn" data-karte-id="' + k.id + '">📋 まとめてコピー</button>'
      + '<button class="btn-sm btn-secondary visit-family-btn" data-karte-id="' + k.id + '">📄 ご家族向け要約</button>'
      + '<button class="btn-sm btn-danger visit-delete-btn" data-karte-id="' + k.id + '">🗑️ 削除</button>'
      + '</div>'
      + '</div>'
      + '</div>';
  }
};


// ─── Family summary ──────────────────────────────────────────
var FamilySummary = {
  open: async function (soapText) {
    document.getElementById('familySummaryContent').style.display = 'none';
    document.getElementById('familySummaryContent').value = '';
    document.getElementById('familySummaryLoading').style.display = 'block';
    document.getElementById('familySummaryActions').style.display = 'none';
    UI.showModal('familySummaryModal');

    try {
      var text = await AI.generateFamilySummary(soapText);
      document.getElementById('familySummaryContent').value = text;
      document.getElementById('familySummaryLoading').style.display = 'none';
      document.getElementById('familySummaryContent').style.display = 'block';
      document.getElementById('familySummaryActions').style.display = 'flex';
    } catch (e) {
      UI.toast('エラー: ' + e.message, 'error');
      UI.hideModal();
    }
  },

  print: function () {
    var content = document.getElementById('familySummaryContent').value;
    if (!content) return;
    var title = document.getElementById('patientInfoInput').value.trim() || '患者名';
    var today  = new Date();
    var dateStr = today.getFullYear() + '年' + (today.getMonth()+1) + '月' + today.getDate() + '日';

    var toHtml = function (text) {
      return text
        .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
        .replace(/^## (.+)$/gm,'<h2>$1</h2>')
        .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
        .replace(/\n\n/g,'</p><p>').replace(/\n/g,'<br>');
    };

    var html = '<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">'
      + '<title>診察のご報告</title><style>'
      + '@page{size:A4;margin:22mm 20mm 20mm 20mm}'
      + '*{margin:0;padding:0;box-sizing:border-box}'
      + 'body{font-family:"Hiragino Kaku Gothic ProN","メイリオ",sans-serif;font-size:11pt;line-height:2;color:#222}'
      + '.hdr{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:3px solid #1a6b9a;padding-bottom:8px;margin-bottom:16px}'
      + '.hdr h1{font-size:15pt;color:#1a6b9a}'
      + '.hdr .d{font-size:9pt;color:#666}'
      + '.body p{margin-bottom:10px}'
      + '.body h2{font-size:11pt;color:#1a6b9a;border-left:4px solid #1a6b9a;padding-left:8px;margin:14px 0 5px;font-weight:bold}'
      + '.ftr{position:fixed;bottom:12mm;left:20mm;right:20mm;border-top:1px solid #eee;padding-top:6px;font-size:8pt;color:#aaa;text-align:center}'
      + '</style></head><body>'
      + '<div class="hdr"><h1>🐾 診察のご報告　' + title + '</h1><div class="d">' + dateStr + '</div></div>'
      + '<div class="body"><p>' + toHtml(content) + '</p></div>'
      + '<div class="ftr">Vets SOAP Scribe にて自動生成 — ご不明な点はスタッフにお声がけください</div>'
      + '<script>window.onload=function(){window.print()}<\/script>'
      + '</body></html>';

    var blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    var url  = URL.createObjectURL(blob);
    window.open(url, '_blank');
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
};


// ─── AIチェック（誤変換・ミス指摘パネル）──────────────────────
var AICheck = {
  _running: false,

  reset: function () {
    document.getElementById('aiCheckPanel').style.display = 'none';
    document.getElementById('aiCheckList').innerHTML = '';
    document.getElementById('aiCheckStatus').textContent = '';
    document.getElementById('aiCheckStatus').className = '';
  },

  // カルテ生成後に自動実行。再チェックボタンからも呼ばれる
  run: async function () {
    if (this._running) return;
    var soap    = document.getElementById('resSoap').value;
    var fullLog = document.getElementById('resFull').value;
    if (!soap.trim() || !fullLog.trim()) return;

    var panel  = document.getElementById('aiCheckPanel');
    var status = document.getElementById('aiCheckStatus');
    var list   = document.getElementById('aiCheckList');
    var btn    = document.getElementById('rerunCheckBtn');

    this._running = true;
    panel.style.display = 'block';
    status.textContent = 'AIが会話ログとカルテを突き合わせてチェック中...';
    status.className = 'checking';
    list.innerHTML = '';
    btn.disabled = true;

    try {
      var karte = Session.get(State.currentKarteId);
      var issues = await AI.reviewKarte(fullLog, soap, karte ? karte.patientInfo : '');
      status.textContent = '';
      status.className = '';
      this._render(issues);
    } catch (e) {
      console.error('[VSS] AIチェックエラー:', e);
      status.textContent = '❌ チェック失敗: ' + e.message + '（「再チェック」で再試行できます）';
      status.className = 'error';
    } finally {
      this._running = false;
      btn.disabled = false;
    }
  },

  _render: function (issues) {
    var esc = SOAP._escapeHtml.bind(SOAP);
    var list = document.getElementById('aiCheckList');
    if (!issues.length) {
      list.innerHTML = '<div class="ai-check-ok">✅ 誤変換・ミスの疑いは見つかりませんでした</div>';
      return;
    }
    var order = { high: 0, medium: 1, low: 2 };
    var rank = function (s) { return order[s] !== undefined ? order[s] : 9; };
    issues.sort(function (a, b) { return rank(a.severity) - rank(b.severity); });
    var icons = { '誤変換': '🔤', '数値': '🔢', '根拠なし': '❓', '記載漏れ': '📝', '取り違え': '⇄', '振り分けミス': '🗂' };
    list.innerHTML = issues.map(function (it) {
      var sev = /^(high|medium|low)$/.test(it.severity) ? it.severity : 'low';
      var fixText = (it.type || 'その他') + '（' + (it.location || '') + '）: '
        + (it.text ? '「' + it.text + '」— ' : '') + (it.issue || '')
        + (it.suggestion ? ' → ' + it.suggestion : '');
      return '<div class="ai-issue ' + sev + '" data-quote="' + esc(it.text || '') + '">'
        + '<button class="issue-add-fix" data-fix-text="' + esc(fixText) + '">＋メモ</button>'
        + '<span class="issue-tag">' + (icons[it.type] || '⚠️') + ' ' + esc(it.type || 'その他') + '</span>'
        + '<span class="issue-loc">' + esc(it.location || '') + '</span>'
        + (it.text ? '<span class="issue-quote">' + esc(it.text) + '</span> — ' : '')
        + esc(it.issue || '')
        + (it.suggestion ? '<span class="issue-fix">→ ' + esc(it.suggestion) + '</span>' : '')
        + '</div>';
    }).join('');
  },

  // 指摘クリックでカルテ内の該当箇所を選択表示
  locate: function (quote) {
    if (!quote) return;
    var ta = document.getElementById('resSoap');
    var idx = ta.value.indexOf(quote);
    if (idx === -1) { UI.toast('カルテ内に該当箇所が見つかりません（編集済み？）', 'info'); return; }
    ta.focus();
    ta.setSelectionRange(idx, idx + quote.length);
    // 選択位置までスクロール（行数×行高で概算）
    var lines = ta.value.slice(0, idx).split('\n').length;
    var lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 18;
    ta.scrollTop = Math.max(0, (lines - 3) * lineHeight);
  }
};


// ─── 会話ログ（区間ごと・時刻から音声を再生）────────────────
// 音声はメモリ内にだけ持ち、ウィンドウを閉じると消える（保存しない）。
var Transcript = {
  _url: null,

  render: function (karte) {
    var list = document.getElementById('transcriptList');
    var corrEl = document.getElementById('transcriptCorrections');
    if (!list) return;
    if (!karte || !karte.transcript) { list.innerHTML = ''; if (corrEl) corrEl.innerHTML = ''; return; }
    var esc = SOAP._escapeHtml.bind(SOAP);
    var segs = karte.transcript.segments;
    var speakers = {}, offtopic = {};
    ((karte.extraction && karte.extraction.segments) || []).forEach(function (s) {
      speakers[s.id] = s.speaker; offtopic[s.id] = s.offtopic;
    });
    var label = (VSS.render && VSS.render.SPEAKER_LABEL) || {};
    var fmt = VSS.extract.fmtTime;
    list.innerHTML = segs.map(function (s, i) {
      if (!s.text) return '';
      var hasAudio = karte.audio && karte.audio[i];
      var changed = s.raw_text && s.raw_text !== s.text;
      return '<div class="tr-seg' + (offtopic[s.id] ? ' offtopic' : '') + '">'
        + '<button class="tr-time" data-idx="' + i + '"' + (hasAudio ? '' : ' disabled') + ' title="この区間の音声を再生">▶ ' + fmt(s.start) + '</button>'
        + '<span class="tr-speaker">' + esc(label[speakers[s.id]] || '') + (offtopic[s.id] ? '［雑談］' : '') + '</span>'
        + '<span class="tr-text"' + (changed ? ' title="訂正前: ' + esc(s.raw_text) + '"' : '') + '>' + esc(s.text) + (changed ? ' <span class="tr-fixed">訂正あり</span>' : '') + '</span>'
        + '</div>';
    }).join('');
    var corr = karte.transcript.corrections || [];
    if (corrEl) {
      corrEl.innerHTML = corr.length
        ? '<details><summary>自動訂正した語（' + corr.length + '件）</summary>' + corr.map(function (c) {
            return '<div>' + esc(c.segment_id) + ': 「' + esc(c.from) + '」→「' + esc(c.to) + '」'
              + (c.reason === 'dict' ? '（辞書）' : '（AI・文脈）') + '</div>';
          }).join('') + '</details>'
        : '';
    }
  },

  play: function (karte, idx) {
    var a = karte && karte.audio && karte.audio[idx];
    if (!a) return;
    var player = document.getElementById('transcriptPlayer');
    if (this._url) URL.revokeObjectURL(this._url);
    this._url = URL.createObjectURL(a.blob);
    player.src = this._url;
    player.play().catch(function (e) { UI.toast('再生できませんでした: ' + e.message, 'error'); });
  }
};

function renderWarnings(r, extraWarnings) {
  var esc = SOAP._escapeHtml.bind(SOAP);
  var lines = [];
  (extraWarnings || []).concat(r.warnings || []).forEach(function (w) { lines.push('⚠️ ' + esc(w)); });
  (r.missing || []).forEach(function (m) { lines.push('📝 記載漏れの可能性: ' + esc(m.label || m)); });
  (r.sanity || []).forEach(function (m) { lines.push('🔢 ' + esc(m.message || m)); });
  (r.lowConfidence || []).forEach(function (m) {
    lines.push('❓ 要確認（' + esc(m.label || '') + '）: ' + esc(m.text || '') + (m.note ? '（' + esc(m.note) + '）' : ''));
  });
  var warnEl = document.getElementById('missingWarning');
  if (lines.length) { warnEl.innerHTML = lines.join('<br>'); warnEl.style.display = 'block'; }
  else { warnEl.innerHTML = ''; warnEl.style.display = 'none'; }
}

// ─── Main recording flow ──────────────────────────────────────
// chunks: Recording.stop() の戻り値。appendKarteId があれば、そのカルテに録音を追記して作り直す。
async function runProcessWithAI(chunks, extraWarnings, appendKarteId) {
  var apiKey  = Settings.get('api_key');
  var provider = Settings.get('llm_provider') || 'openai';
  var base = appendKarteId ? Session.get(appendKarteId) : null;
  var templateId = base ? base.mode : document.getElementById('modeSelect').value;
  var patientInfo = base ? base.patientInfo : document.getElementById('patientInfoInput').value.trim();
  var customDict = Settings.get('custom_dict');
  console.log('[VSS] runProcessWithAI: chunks=' + chunks.length + ', provider=' + provider + ', append=' + !!base);

  if (!apiKey) { UI.setProcessing(null); UI.toast('設定からOpenAI APIキー（音声認識用）を入力してください', 'error'); return; }
  if (provider === 'claude' && !Settings.get('anthropic_key')) { UI.setProcessing(null); UI.toast('設定からAnthropic APIキーを入力してください', 'error'); return; }

  try {
    UI.setProcessing('文字起こし中... (0/' + chunks.length + ' 区間)');
    var stt = await VSS.stt.transcribeAll(chunks, {
      apiKey: apiKey,
      model: Settings.get('stt_model') || 'gpt-transcribe',
      customDict: customDict,
      fetchFn: function (url, opt) { return fetchWithTimeout(url, opt, 120000); }
    }, function (done, total) {
      UI.setProcessing('文字起こし中... (' + done + '/' + total + ' 区間)');
    });

    UI.setProcessing('カルテを作成中...');
    var r = await VSS.pipeline.process({
      chunks: chunks,
      texts: stt.texts,
      prevSegments: base && base.transcript ? base.transcript.segments : [],
      prevCorrections: base && base.transcript ? base.transcript.corrections : [],
      templateId: templateId,
      patientInfo: patientInfo,
      customDict: customDict,
      warnings: (extraWarnings || []).concat(stt.warnings)
    }, { callJson: callLLMJson });

    UI.setProcessing(null);
    var audio = (base && base.audio ? base.audio : []).concat(chunks.map(function (c) { return { blob: c.blob }; }));
    var data = {
      soap: r.soap_text, fullText: r.full_log, mode: templateId, patientInfo: patientInfo,
      transcript: r.transcript, extraction: r.extraction, audio: audio, generatedSoap: r.soap_text,
      takes: (base ? (base.takes || 1) : 0) + 1
    };
    var karte = base ? Session.update(base.id, data) : Session.add(data);
    State.currentKarteId = karte.id;

    document.getElementById('resSoap').value = r.soap_text;
    document.getElementById('resFull').value = r.full_log;
    document.getElementById('soapResult').style.display = 'block';
    Transcript.render(karte);
    renderWarnings(r, []);

    // 誤変換・ミスチェックを自動実行（バックグラウンド、コピー操作をブロックしない）
    AICheck.reset();
    AICheck.run();
  } catch (e) {
    UI.setProcessing(null);
    console.error('[VSS] runProcessWithAI エラー:', e);
    var msg = e.message;
    if (e.code === 'NO_SPEECH') {
      msg = '音声をほとんど聞き取れませんでした。<br>'
        + '・録音中に「音声レベルバー」が動いているか確認してください<br>'
        + '・Macの「システム設定 → サウンド → 入力」で正しいマイクが選ばれ、入力レベルが動くか確認してください<br>'
        + '・Chromeのマイク設定（chrome://settings/content/microphone）で使用デバイスを確認してください';
    } else {
      msg = SOAP._escapeHtml(msg);
    }
    UI.toast('エラー: ' + e.message, 'error');
    var errEl = document.getElementById('missingWarning');
    if (errEl) { errEl.innerHTML = '❌ ' + msg; errEl.style.display = 'block'; }
  }
}


// ─── Events ──────────────────────────────────────────────────
function bindEventsSafe() {
  // Split bindEvents into sections so one failure doesn't block the rest
  var sections = [
    bindEvents_settings,
    bindEvents_modals,
    bindEvents_recording,
    bindEvents_results,
    bindEvents_session,
    bindEvents_familySummary,
    bindEvents_fixNotes
  ];
  sections.forEach(function (fn, i) {
    try { fn(); console.log('[VSS] bindEvents section ' + i + ' (' + fn.name + ') OK'); } catch (e) { console.error('[VSS] bindEvents section ' + i + ' (' + fn.name + ') エラー:', e); }
  });
  FixNotes.render();
}

function readFileText(file) {
  return new Promise(function (resolve, reject) {
    var reader = new FileReader();
    reader.onload  = function () { resolve(reader.result); };
    reader.onerror = function () { reject(reader.error); };
    reader.readAsText(file, 'utf-8');
  });
}

function bindEvents_settings() {
  document.getElementById('settingsBtn').addEventListener('click', function () {
    Settings.load();
    UI.showModal('settingsModal');
  });
  document.getElementById('saveSettingsBtn').addEventListener('click', function () {
    Settings.save();
    UI.hideModal();
    UI.toast('設定を保存しました', 'success');
  });
  document.getElementById('connTestBtn').addEventListener('click', function () {
    var btn = this;
    Settings.save();
    btn.disabled = true;
    ConnTest.run(document.getElementById('connTestResult')).then(function () { btn.disabled = false; });
  });
  document.getElementById('sLlmProvider').addEventListener('change', function () {
    document.getElementById('anthropicKeyGroup').style.display = this.value === 'claude' ? 'block' : 'none';
  });

  // 診療項目CSV ドラッグ＆ドロップ
  (function () {
    var refDropZone    = document.getElementById('refDataDropZone');
    var refFileInput   = document.getElementById('refDataFileInput');
    var refDataTextarea = document.getElementById('sRefData');
    if (!refDropZone || !refFileInput || !refDataTextarea) return;

    function loadRefDataCSV(file) {
      readFileText(file).then(function (text) {
        var cleaned = text.replace(/^\uFEFF/, '');
        var lines = cleaned.split(/\r?\n/).filter(function (l) { return l.trim(); });
        if (!lines.length) { UI.toast('CSVが空です', 'error'); return; }
        var hasHeader = lines[0] && !/^\d/.test(lines[0].trim());
        var dataLines = hasHeader ? lines.slice(1) : lines;
        var formatted = dataLines.map(function (l) { return l.trim(); }).filter(Boolean).join('\n');
        if (refDataTextarea.value.trim()) {
          refDataTextarea.value = refDataTextarea.value.trim() + '\n' + formatted;
        } else {
          refDataTextarea.value = formatted;
        }
        Settings.save();
        UI.toast(file.name + ' — ' + dataLines.length + '件の診療項目を読み込みました', 'success');
        refDropZone.classList.add('loaded');
        refDropZone.innerHTML = '<span class="drop-icon">✅</span>' + file.name + '（' + dataLines.length + '件）';
      }).catch(function (e) {
        UI.toast('CSV読み込みエラー: ' + e.message, 'error');
      });
    }

    refDropZone.addEventListener('dragover', function (e) { e.preventDefault(); refDropZone.classList.add('dragover'); });
    refDropZone.addEventListener('dragleave', function (e) { e.preventDefault(); refDropZone.classList.remove('dragover'); });
    refDropZone.addEventListener('drop', function (e) {
      e.preventDefault(); refDropZone.classList.remove('dragover');
      var files = e.dataTransfer.files;
      if (files.length && /\.csv$/i.test(files[0].name)) { loadRefDataCSV(files[0]); }
      else { UI.toast('CSVファイルをドロップしてください', 'error'); }
    });
    refDropZone.addEventListener('click', function () { refFileInput.click(); });
    refFileInput.addEventListener('change', function (e) {
      if (e.target.files[0]) loadRefDataCSV(e.target.files[0]);
      refFileInput.value = '';
    });
  })();
}

function bindEvents_modals() {
  // Modal close buttons
  document.querySelectorAll('[data-close]').forEach(function (btn) {
    btn.addEventListener('click', UI.hideModal);
  });
  document.getElementById('modalOverlay').addEventListener('click', function (e) {
    if (e.target === this) UI.hideModal();
  });
}

function bindEvents_recording() {
  // 録音開始（appendKarteId があれば、そのカルテへの追記録音）
  async function startRecording(appendKarteId) {
    if (!Settings.get('api_key')) { UI.toast('設定からOpenAI APIキー（音声認識用）を入力してください', 'error'); return; }
    if (Settings.get('llm_provider') === 'claude' && !Settings.get('anthropic_key')) { UI.toast('設定からAnthropic APIキーを入力してください', 'error'); return; }
    if (State.recState !== 'idle') return;
    try {
      var stream = await Mic.getStream();
      var base = appendKarteId ? Session.get(appendKarteId) : null;
      State.appendTo = base ? base.id : null;
      Recording.start(stream, base ? (base.takes || 1) + 1 : 1);
      State.recState = 'recording';
      UI.setRecordingState('recording');
      var label = document.querySelector('#recordingStatus .rec-label');
      if (label) label.textContent = base ? '追記録音中（表示中のカルテに追加）' : '録音中';
      // 権限許可後はデバイス名が取得できるようになるため一覧を更新
      Mic.populate();
    } catch (e) {
      console.error('[VSS] マイクアクセスエラー:', e.name, e.message);
      UI.toast('マイクのアクセスが拒否されました', 'error');
      var msg = e.name === 'NotFoundError'
        ? '❌ マイクが見つかりません。マイクが接続されているか確認してください。'
        : '❌ マイクへのアクセスが許可されていません。次の2箇所を確認してください。<br>'
          + '① Macの「システム設定 → プライバシーとセキュリティ → マイク」で Google Chrome にチェックが入っているか<br>'
          + '② Chromeのアドレスバーに <code>chrome://settings/content/microphone</code> を貼り付けて開き、'
          + 'このアプリ（chrome-extension://で始まるアドレス）がブロックされていないか（ブロック済みなら削除して許可に）';
      var errEl = document.getElementById('missingWarning');
      if (errEl) { errEl.innerHTML = msg; errEl.style.display = 'block'; }
    }
  }

  document.getElementById('recStartBtn').addEventListener('click', function () {
    // 一時停止中の再開
    if (State.recState === 'paused' && State.mediaStream) {
      Recording.resume();
      State.recState = 'recording';
      UI.setRecordingState('recording');
      return;
    }
    startRecording(null);
  });

  // 追記録音: 表示中のカルテに録音を足して作り直す（説明の追加・言い忘れ用）
  document.getElementById('appendRecBtn').addEventListener('click', function () {
    var karte = Session.get(State.currentKarteId);
    if (!karte) return;
    if (!karte.transcript) { UI.toast('このカルテには追記できません（v4より前の形式です）', 'error'); return; }
    var edited = document.getElementById('resSoap').value !== karte.generatedSoap;
    if (edited && !confirm('カルテを手で直した内容は、追記録音のあと作り直すと消えます。\n直した内容が必要なら先にコピーしてください。\n追記録音を始めますか？')) return;
    startRecording(karte.id);
  });

  document.getElementById('recPauseBtn').addEventListener('click', function () {
    Recording.pause();
    State.recState = 'paused';
    UI.setRecordingState('paused');
  });

  document.getElementById('recResumeBtn').addEventListener('click', function () {
    Recording.resume();
    State.recState = 'recording';
    UI.setRecordingState('recording');
  });

  document.getElementById('recStopBtn').addEventListener('click', async function () {
    console.log('[VSS] 停止ボタン押下, recState=' + State.recState);
    State.recState = 'idle';
    UI.setRecordingState('idle');
    UI.setProcessing('録音データを処理中...');
    var appendTo = State.appendTo;
    State.appendTo = null;
    var chunks = await Recording.stop();
    var totalSize = chunks.reduce(function (sum, c) { return sum + c.blob.size; }, 0);
    console.log('[VSS] 録音停止: totalSize=' + totalSize + ', chunks=' + chunks.length + ', maxAudioLevel=' + State.maxAudioLevel.toFixed(3));
    if (totalSize < 100) {
      UI.setProcessing(null);
      UI.toast('録音データがありません。もう一度お試しください。', 'error');
      return;
    }
    // 録音全体を通してマイクがほぼ無音だった場合、文字起こしに送らず中断する
    // （無音の音声は音声認識が「検査・検査…」のような存在しない文を出す原因になる）
    if (State.levelMeterActive && State.maxAudioLevel < SILENCE_PEAK_THRESHOLD) {
      UI.setProcessing(null);
      var msg = '❌ 録音中にマイクから音声が検出されませんでした。カルテ作成を中断しました。<br>'
        + '・Macの「システム設定 → サウンド → 入力」で正しいマイクが選ばれているか確認してください<br>'
        + '・iPhoneやAirPods等が入力デバイスとして選ばれていると無音になることがあります<br>'
        + '・Chromeのマイク設定（chrome://settings/content/microphone）も確認してください';
      var errEl = document.getElementById('missingWarning');
      if (errEl) { errEl.innerHTML = msg; errEl.style.display = 'block'; }
      UI.toast('マイクから音声が検出されませんでした', 'error');
      return;
    }
    // 区間ごとの無音チェック: ほぼ無音の区間は文字起こしに送らない
    var extraWarnings = [];
    var kept = chunks.filter(function (c) { return c.peak >= SILENCE_PEAK_THRESHOLD && c.blob.size > 0; });
    if (kept.length && kept.length < chunks.length) {
      console.log('[VSS] 無音区間を除外: ' + (chunks.length - kept.length) + '/' + chunks.length);
      chunks = kept;
    }
    await runProcessWithAI(chunks, extraWarnings, appendTo);
  });
}

function bindEvents_results() {
  // Section copy (current result) — Stockカルテ書式（見出し付き、Sは日付行付き）でコピー
  document.getElementById('soapResult').addEventListener('click', function (e) {
    var btn = e.target.closest('.section-copy-btn');
    if (!btn) return;
    var soap = document.getElementById('resSoap').value;
    var now  = new Date();
    var content = SOAP.formatSectionCopy(soap, btn.dataset.section, now);
    if (!content) return;
    var html = SOAP.formatSectionCopyHtml(soap, btn.dataset.section, now);
    copyRichText(html, content).then(function () {
      Session.markCopied(State.currentKarteId);
      btn.classList.add('copied');
      var orig = btn.textContent;
      btn.textContent = '✅';
      setTimeout(function () { btn.classList.remove('copied'); btn.textContent = orig; }, 1500);
    });
  });

  // Copy all (Stock) — リッチテキスト（見出し・区切り線・■箇条書き付き）でコピー
  document.getElementById('copyStockBtn').addEventListener('click', async function () {
    var soap = document.getElementById('resSoap').value;
    if (!soap.trim()) return;
    try {
      await copyKarteAllToClipboard(soap, new Date());
      Session.markCopied(State.currentKarteId);
      UI.toast('Stockにコピーしました', 'success');
    } catch (e) { UI.toast('コピー失敗', 'error'); }
  });

  // Family summary (current result)
  document.getElementById('familySummaryNewBtn').addEventListener('click', function () {
    var soap = document.getElementById('resSoap').value;
    if (!soap.trim()) return;
    FamilySummary.open(soap);
  });

  // 会話ログ: 時刻ボタンでその区間の音声を再生
  document.getElementById('transcriptList').addEventListener('click', function (e) {
    var b = e.target.closest('.tr-time');
    if (!b) return;
    Transcript.play(Session.get(State.currentKarteId), Number(b.dataset.idx));
  });

  // AIチェック: 再チェック（カルテを手修正した後にも使える）
  document.getElementById('rerunCheckBtn').addEventListener('click', function () {
    AICheck.run();
  });

  // 完了して収納 — 結果パネルを閉じてリセット。
  // カルテは「本日のカルテ」のカードに残り、ヘッダークリックで開け閉めできる。
  document.getElementById('closeResultBtn').addEventListener('click', function () {
    var karte = Session.get(State.currentKarteId);
    if (karte) {
      // パネル上で手修正した内容をカード側に反映してから閉じる
      var soapNow = document.getElementById('resSoap').value;
      karte.soap = soapNow;
      var card = document.querySelector('.visit-card[data-karte-id="' + karte.id + '"]');
      if (card) {
        var ta = card.querySelector('.visit-soap-text');
        if (ta) ta.value = soapNow;
      }
    }
    document.getElementById('resSoap').value = '';
    document.getElementById('resFull').value = '';
    Transcript.render(null);
    var warnEl = document.getElementById('missingWarning');
    if (warnEl) { warnEl.innerHTML = ''; warnEl.style.display = 'none'; }
    AICheck.reset();
    document.getElementById('soapResult').style.display = 'none';
    State.currentKarteId = null;
    UI.toast('「本日のカルテ」に収納しました。カードをクリックすると再度開けます', 'success');
  });

  // AIチェック: 指摘クリックでカルテ内の該当箇所へジャンプ／＋メモで修正メモに追加
  document.getElementById('aiCheckList').addEventListener('click', function (e) {
    var addBtn = e.target.closest('.issue-add-fix');
    if (addBtn) {
      FixNotes.add(addBtn.dataset.fixText);
      addBtn.textContent = '✅';
      addBtn.classList.add('added');
      UI.toast('修正メモに追加しました', 'success');
      return;
    }
    var item = e.target.closest('.ai-issue');
    if (item) AICheck.locate(item.dataset.quote);
  });
}

function bindEvents_fixNotes() {
  document.getElementById('fixNoteBtn').addEventListener('click', function () {
    FixNotes.render();
    UI.showModal('fixNoteModal');
  });

  document.getElementById('fixNoteAddBtn').addEventListener('click', function () {
    var ta = document.getElementById('fixNoteInput');
    if (!ta.value.trim()) return;
    FixNotes.add(ta.value);
    ta.value = '';
  });

  document.getElementById('fixNoteList').addEventListener('click', function (e) {
    var delBtn = e.target.closest('.fix-note-del');
    if (delBtn) FixNotes.remove(Number(delBtn.dataset.idx));
  });

  document.getElementById('fixNoteClearBtn').addEventListener('click', function () {
    if (!FixNotes.load().length) return;
    if (confirm('修正メモを全て削除しますか？')) FixNotes.clear();
  });

  document.getElementById('fixNoteCopyBtn').addEventListener('click', async function () {
    var prompt = FixNotes.buildPrompt();
    if (!prompt) { UI.toast('メモがありません', 'info'); return; }
    try {
      await navigator.clipboard.writeText(prompt);
      UI.toast('コピーしました。Claude Codeに貼り付けてください', 'success');
    } catch (e) {
      UI.toast('コピーに失敗しました: ' + e.message, 'error');
    }
  });
}

// カルテ全体をStock書式（リッチ+プレーン）でコピー
function copyKarteAllToClipboard(soap, dateObj) {
  var days = ['日','月','火','水','木','金','土'];
  var dateStr = dateObj.getFullYear() + String(dateObj.getMonth()+1).padStart(2,'0') + String(dateObj.getDate()).padStart(2,'0') + '（' + days[dateObj.getDay()] + '）';
  var stockText = SOAP.formatForStock(soap, dateStr);
  var stockHtml = SOAP.formatForStockHtml(soap, dateObj);
  return copyRichText(stockHtml, stockText);
}

function bindEvents_session() {
  // Session card events (delegated)
  document.getElementById('sessionList').addEventListener('click', async function (e) {
    // Toggle expand
    var header = e.target.closest('.visit-card-header');
    if (header) {
      header.closest('.visit-card').classList.toggle('expanded');
      return;
    }

    var card = e.target.closest('.visit-card');
    var karteId = card ? card.dataset.karteId : null;
    var karte = karteId ? Session.get(karteId) : null;

    // Section copy — Stockカルテ書式（Sはそのカルテの日付行付き）
    var copyBtn = e.target.closest('.section-copy-btn');
    if (copyBtn && karte) {
      var soap = card.querySelector('.visit-soap-text').value;
      var content = SOAP.formatSectionCopy(soap, copyBtn.dataset.section, karte.date);
      if (!content) return;
      var html = SOAP.formatSectionCopyHtml(soap, copyBtn.dataset.section, karte.date);
      copyRichText(html, content).then(function () {
        Session.markCopied(karte.id);
        copyBtn.classList.add('copied');
        var orig = copyBtn.textContent;
        copyBtn.textContent = '✅';
        setTimeout(function () { copyBtn.classList.remove('copied'); copyBtn.textContent = orig; }, 1500);
      });
      return;
    }

    // Copy all
    var copyAllBtn = e.target.closest('.visit-copy-all-btn');
    if (copyAllBtn && karte) {
      var soapAll = card.querySelector('.visit-soap-text').value;
      try {
        await copyKarteAllToClipboard(soapAll, karte.date);
        Session.markCopied(karte.id);
        UI.toast('Stockにコピーしました', 'success');
      } catch (err) { UI.toast('コピー失敗', 'error'); }
      return;
    }

    // Family summary
    var familyBtn = e.target.closest('.visit-family-btn');
    if (familyBtn && karte) {
      var soapF = card.querySelector('.visit-soap-text').value;
      FamilySummary.open(soapF);
      return;
    }

    // Delete
    var delBtn = e.target.closest('.visit-delete-btn');
    if (delBtn && karte) {
      var msg = karte.copied
        ? 'このカルテを削除しますか？'
        : 'このカルテはまだコピーされていません。Stockに貼り付け済みですか？\n削除すると復元できません。';
      if (!confirm(msg)) return;
      Session.remove(karte.id);
      if (State.currentKarteId === karte.id) State.currentKarteId = null;
      UI.toast('削除しました', 'info');
    }
  });
}

function bindEvents_familySummary() {
  document.getElementById('printFamilySummaryBtn').addEventListener('click', function () { FamilySummary.print(); });
  document.getElementById('copyFamilySummaryBtn').addEventListener('click', async function () {
    var text = document.getElementById('familySummaryContent').value;
    await navigator.clipboard.writeText(text);
    UI.toast('コピーしました', 'success');
  });
}


// ─── 未コピーのカルテがある状態での誤クローズを防ぐ ─────────
// （音声もカルテも保存されないため、貼り忘れて閉じる＝完全消失）
window.addEventListener('beforeunload', function (e) {
  if (State.recState !== 'idle' || Session.hasUncopied()) {
    e.preventDefault();
    e.returnValue = '';
  }
});

document.addEventListener('dragover', function (e) { e.preventDefault(); });
document.addEventListener('drop', function (e) { e.preventDefault(); });

// ─── Init ────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', function () {
  try {
    // 旧バージョン(v2.x)が保存していた患者・診察データを削除する
    // （v3からはアプリにデータを保存しない方針のため）
    try { indexedDB.deleteDatabase('VetSOAPDB'); } catch (e) { /* noop */ }
    try { localStorage.removeItem('vss_gas_url'); } catch (e) { /* noop */ }

    bindEventsSafe();
    Mic.bind();
    document.getElementById('soapResult').style.display = 'none';
    console.log('[VSS] 起動完了（v4: データ非保存モード）');
  } catch (e) {
    console.error('[VSS] 起動エラー:', e);
  }
});
