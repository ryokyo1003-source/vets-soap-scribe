// VSS v4 — カルテのテンプレート定義
// 抽出LLMは「どの欄(field)に何を入れたか」をJSONで返し、カルテ本文はコードが組み立てる。
// 必須欄の未記載チェック（missing）もここの required を使ってコードで判定する。
(function (root) {
  'use strict';
  var VSS = root.VSS = root.VSS || {};

  // 全テンプレート共通の欄。section は Stock の見出しに対応（TX = [処置・処方・費用]）
  var FIELDS = {
    chief_complaint: { section: 'S', label: '主訴', guide: '来院理由を1行で（ご家族の言葉を簡潔に）' },
    history:         { section: 'S', label: '問診', guide: 'ご家族が報告した症状・経過・自宅での様子・食事内容。1項目1行で簡潔に' },
    appetite:        { section: 'S', label: '食欲', guide: '会話に出た場合のみ。例: あり / 低下 / 廃絶' },
    energy:          { section: 'S', label: '元気', guide: '会話に出た場合のみ' },
    urination:       { section: 'S', label: '排尿', guide: '会話に出た場合のみ' },
    defecation:      { section: 'S', label: '排便', guide: '会話に出た場合のみ' },
    vomiting:        { section: 'S', label: '嘔吐', guide: '会話に出た場合のみ' },
    bw:              { section: 'O', label: 'BW',  guide: '体重。単位付き（犬猫は kg、鳥・小動物は g も可）' },
    temp:            { section: 'O', label: 'T',   guide: '体温。例: 38.6℃' },
    hr:              { section: 'O', label: 'P',   guide: '心拍数。例: 120 bpm' },
    murmur:          { section: 'O', label: 'CM',  guide: '心雑音。例: Levine 3/6' },
    rr:              { section: 'O', label: 'R',   guide: '呼吸数。例: 30 bpm' },
    exam:            { section: 'O', label: '身体所見', guide: '獣医師が実際に確認した所見のみ。1所見1行' },
    tests:           { section: 'O', label: '検査結果', guide: '実施した検査とその結果のみ。1検査1行' },
    dental:          { section: 'O', label: '歯科所見', guide: '歯式・歯周ポケット・動揺度・抜歯部位など' },
    assessment:      { section: 'A', label: '評価', guide: '診断名・鑑別診断・病態の評価のみ（何をするかは書かない）' },
    anesthesia:      { section: 'P', label: '麻酔', guide: '麻酔・鎮静の方法、薬剤、時間（会話にあるもののみ）' },
    procedure:       { section: 'P', label: '手術・処置内容', guide: '術式、所要時間、術中所見' },
    plan:            { section: 'P', label: '計画', guide: '治療方針・処方・ご家族への説明と合意内容。1項目1行' },
    next_visit:      { section: 'P', label: '次回', guide: '再診日・次回予定' },
    treatment:       { section: 'TX', label: '処置・処方', guide: '本日実際に実施した処置・処方した薬（薬名・用量・日数）。金額は会話にあれば' },
    memo:            { section: 'MEMO', label: 'MEMO', guide: '予約確定日・連絡先確認など事務的な事項のみ' }
  };

  var SECTION_ORDER = ['S', 'O', 'A', 'P', 'TX', 'MEMO'];
  var SECTION_HEADER = { S: '[S]', O: '[O]', A: '[A]', P: '[P]', TX: '[処置・処方・費用]', MEMO: '[MEMO]' };

  var ALL_CLINICAL = ['chief_complaint','history','appetite','energy','urination','defecation','vomiting',
    'bw','temp','hr','murmur','rr','exam','tests','assessment','plan','next_visit','treatment','memo'];

  var TEMPLATES = {
    soap: {
      label: '診察（SOAP）',
      fields: ALL_CLINICAL,
      required: ['chief_complaint', 'bw', 'temp', 'assessment', 'plan'],
      note: '通常の診察。'
    },
    recheck: {
      label: '再診',
      fields: ALL_CLINICAL,
      required: ['chief_complaint', 'bw', 'plan'],
      note: '再診。前回からの経過（改善・悪化・変化なし）を問診に必ず入れること。'
    },
    interview: {
      label: '受付問診',
      fields: ['chief_complaint','history','appetite','energy','urination','defecation','vomiting','memo'],
      required: ['chief_complaint'],
      note: '受付での問診。[S]だけを作る。O/A/P は作らない。'
    },
    surgery: {
      label: '手術・麻酔',
      fields: ['chief_complaint','bw','temp','hr','rr','exam','tests','assessment','anesthesia','procedure','plan','next_visit','treatment','memo'],
      required: ['bw', 'procedure', 'anesthesia'],
      note: '手術・麻酔下処置の記録。主訴には手術目的を書く。'
    },
    dental: {
      label: '歯科',
      fields: ['chief_complaint','history','appetite','bw','temp','hr','rr','exam','dental','tests','assessment','anesthesia','procedure','plan','next_visit','treatment','memo'],
      required: ['chief_complaint', 'bw', 'dental'],
      note: '歯科処置。歯式は 101〜411 の Triadan 方式で書かれていればそのまま残す。'
    },
    phone: {
      label: '電話相談',
      fields: ['chief_complaint','history','appetite','energy','urination','defecation','vomiting','assessment','plan','next_visit','memo'],
      required: ['chief_complaint', 'plan'],
      note: '電話での相談。身体検査はしていないので O は作らない。'
    }
  };

  // 種別ごとの必須欄の調整（鳥・小動物は体温を日常的に測らない）
  var SPECIES_ADJUST = {
    '鳥':        { drop: ['temp'] },
    'ハムスター': { drop: ['temp'] },
    'デグー':     { drop: ['temp'] },
    'チンチラ':   { drop: ['temp'] },
    'モルモット': { drop: ['temp'] },
    '爬虫類':     { drop: ['temp'] }
  };

  function requiredFields(templateId, species) {
    var t = TEMPLATES[templateId] || TEMPLATES.soap;
    var req = t.required.slice();
    var adj = SPECIES_ADJUST[species];
    if (adj) req = req.filter(function (f) { return adj.drop.indexOf(f) === -1; });
    return req;
  }

  // 患者情報・会話から種別を推定（明示 > 語の出現）。推定できなければ ''。
  function detectSpecies(text) {
    text = String(text || '');
    var rules = [
      ['鳥', /鳥|インコ|オウム|文鳥|セキセイ|オカメ|ヨウム|九官鳥|フィンチ|そのう|総排泄腔|蝋膜/],
      ['うさぎ', /うさぎ|ウサギ|兎|盲腸便/],
      ['フェレット', /フェレット/],
      ['ハムスター', /ハムスター/],
      ['モルモット', /モルモット/],
      ['チンチラ', /チンチラ/],
      ['デグー', /デグー/],
      ['爬虫類', /爬虫類|カメ|トカゲ|ヘビ|リクガメ|ヒョウモン|フトアゴ/],
      ['猫', /猫|ねこ|ネコ|キャット/],
      ['犬', /犬|いぬ|イヌ|ワンちゃん|ドッグ|プードル|チワワ|柴|ダックス|レトリーバー/]
    ];
    for (var i = 0; i < rules.length; i++) if (rules[i][1].test(text)) return rules[i][0];
    return '';
  }

  VSS.templates = {
    FIELDS: FIELDS,
    SECTION_ORDER: SECTION_ORDER,
    SECTION_HEADER: SECTION_HEADER,
    TEMPLATES: TEMPLATES,
    requiredFields: requiredFields,
    detectSpecies: detectSpecies
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = VSS.templates;
})(typeof globalThis !== 'undefined' ? globalThis : this);
