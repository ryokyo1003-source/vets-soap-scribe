// VSS v4 — 抽出結果からカルテ本文・会話ログ・未記載/要確認リストを組み立てる（LLMは使わない）
// 出力するカルテ本文は v3 と同じ中間書式（[S]〜[MEMO]）。Stock用の整形（■・日付行・HTML）は app.js の SOAP.* が担当。
(function (root) {
  'use strict';
  var VSS = root.VSS = root.VSS || {};
  var T = VSS.templates || (typeof require !== 'undefined' ? require('./templates.js') : null);
  var E = VSS.extract || (typeof require !== 'undefined' ? require('./extract.js') : null);

  var SPEAKER_LABEL = { VET: '獣医師', OWNER: 'ご家族', STAFF: 'スタッフ', MIXED: '複数', UNKNOWN: '不明' };

  function byField(items) {
    var m = {};
    items.forEach(function (it) { if (!it.excluded) (m[it.field] = m[it.field] || []).push(it.text); });
    return m;
  }

  function oneLine(arr) { return (arr || []).join('、'); }

  function renderSoapText(extraction, templateId) {
    var f = byField(extraction.items);
    var out = [];

    // [S]
    out.push('[S]');
    if (f.chief_complaint) out.push('主訴：' + oneLine(f.chief_complaint));
    (f.history || []).forEach(function (t) { out.push(t); });
    var status = [['appetite', '食欲'], ['energy', '元気'], ['urination', '排尿'], ['defecation', '排便'], ['vomiting', '嘔吐']]
      .filter(function (p) { return f[p[0]]; })
      .map(function (p) { return p[1] + '：' + oneLine(f[p[0]]); });
    if (status.length) { out.push(''); out.push(status.join('　')); }
    out.push('');

    // [O] — バイタルは1行にまとめる（Stock整形で ■ を付けない行）
    out.push('[O]');
    var vit = [];
    if (f.bw) vit.push('BW: ' + oneLine(f.bw));
    if (f.temp) vit.push('T: ' + oneLine(f.temp));
    if (f.hr) vit.push('P: ' + oneLine(f.hr));
    if (f.murmur) vit.push('CM: ' + oneLine(f.murmur));
    if (f.rr) vit.push('R: ' + oneLine(f.rr));
    if (vit.length) out.push(vit.join('　'));
    ['exam', 'tests', 'dental'].forEach(function (k) { (f[k] || []).forEach(function (t) { out.push(t); }); });
    out.push('');

    // [A]
    out.push('[A]');
    (f.assessment || []).forEach(function (t) { out.push(t); });
    out.push('');

    // [P]
    out.push('[P]');
    (f.anesthesia || []).forEach(function (t) { out.push('麻酔：' + t); });
    (f.procedure || []).forEach(function (t) { out.push(t); });
    (f.plan || []).forEach(function (t) { out.push(t); });
    (f.next_visit || []).forEach(function (t) { out.push('次回：' + t); });
    out.push('');

    // [処置・処方・費用] — 行頭記号は付けない（ハロペブリッジの明細行と誤認させないため。金額@付きの行はStock整形で「・」が付く）
    out.push('[処置・処方・費用]');
    (f.treatment || []).forEach(function (t) { out.push(t); });
    out.push('');

    out.push('[MEMO]');
    (f.memo || []).forEach(function (t) { out.push(t); });

    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // 会話ログ: 文字起こし（訂正適用後）を時刻・話者つきで。LLMの書き換えは入らない。
  function renderFullLog(segments, extraction) {
    var sp = (extraction && extraction.speakers) || {};
    var off = (extraction && extraction.offtopic) || {};
    return segments.map(function (s) {
      var who = SPEAKER_LABEL[sp[s.id]] || '';
      return '[' + E.fmtTime(s.start) + ']' + (who ? ' ' + who + '（推定）' : '') + (off[s.id] ? '［雑談］' : '') + ' ' + (s.text || '（聞き取れず）');
    }).join('\n');
  }

  // 必須欄の未記載（テンプレートと動物種から判定）
  function computeMissing(extraction, templateId, species) {
    var have = {};
    extraction.items.forEach(function (it) { if (!it.excluded) have[it.field] = true; });
    return T.requiredFields(templateId, species)
      .filter(function (k) { return !have[k]; })
      .map(function (k) { var fd = T.FIELDS[k]; return '[' + (fd.section === 'TX' ? '処置・処方・費用' : fd.section) + '] ' + fd.label; });
  }

  var WEIGHT_RANGES_KG = {
    '犬': [0.5, 80], '猫': [1.0, 12], 'うさぎ': [0.5, 6], '鳥': [0.01, 1.5], 'ハムスター': [0.02, 0.06],
    'フェレット': [0.5, 2.5], 'モルモット': [0.5, 1.5], 'チンチラ': [0.3, 0.8], 'デグー': [0.15, 0.35]
  };

  function parseWeightKg(text) {
    var m = String(text || '').replace(/，/g, ',').match(/([\d.]+)\s*(kg|ｋｇ|キロ|g|ｇ|グラム)/i);
    if (!m) return null;
    var v = parseFloat(m[1]);
    if (isNaN(v)) return null;
    return /^(g|ｇ|グラム)$/i.test(m[2]) ? v / 1000 : v;
  }

  // 数値の妥当性（動物種の体重範囲・体温・手術時間）。結果は「要確認」として表示するだけで本文は変えない。
  function sanityChecks(extraction, species) {
    var warn = [];
    var f = byField(extraction.items);
    (f.bw || []).forEach(function (t) {
      var kg = parseWeightKg(t);
      if (kg === null) { warn.push('[O] 体重「' + t + '」の単位が読み取れません'); return; }
      var r = WEIGHT_RANGES_KG[species];
      if (r && (kg < r[0] || kg > r[1])) warn.push('[O] 体重 ' + t + ' は' + species + 'として範囲外です（目安 ' + r[0] + '〜' + r[1] + 'kg）。数値の聞き違いの可能性があります');
    });
    (f.temp || []).forEach(function (t) {
      var m = String(t).match(/([\d.]+)/);
      if (!m) return;
      var v = parseFloat(m[1]);
      if (v > 0 && v < 35) warn.push('[O] 体温 ' + t + ' は低すぎます。数値の聞き違いの可能性があります');
      if (v > 43.5) warn.push('[O] 体温 ' + t + ' は高すぎます。数値の聞き違いの可能性があります');
    });
    (f.procedure || []).concat(f.anesthesia || []).forEach(function (t) {
      var m = String(t).match(/(\d+(?:\.\d+)?)\s*分/);
      if (m && parseFloat(m[1]) < 10 && /手術|麻酔|オペ/.test(t)) warn.push('[P] 「' + t + '」の時間が短すぎる可能性があります（例: 30分→3分の聞き違い）');
    });
    return warn;
  }

  // 要確認リスト（confidence=low の項目）
  function lowConfidence(extraction) {
    return extraction.items.filter(function (it) { return it.confidence === 'low'; }).map(function (it) {
      var fd = T.FIELDS[it.field];
      return { field: it.field, label: fd ? fd.label : it.field, text: it.text, note: it.note, segment_ids: it.segment_ids };
    });
  }

  VSS.render = {
    SPEAKER_LABEL: SPEAKER_LABEL,
    renderSoapText: renderSoapText,
    renderFullLog: renderFullLog,
    computeMissing: computeMissing,
    sanityChecks: sanityChecks,
    lowConfidence: lowConfidence,
    parseWeightKg: parseWeightKg
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = VSS.render;
})(typeof globalThis !== 'undefined' ? globalThis : this);
