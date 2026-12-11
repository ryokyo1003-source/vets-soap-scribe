// VSS v4 — 会話からカルテ項目を抽出する（LLM 1回）
// LLMには「どの欄に・何を・どの区間を根拠に」をJSONで返させる。カルテ本文の組み立てはコード側（render.js）。
(function (root) {
  'use strict';
  var VSS = root.VSS = root.VSS || {};
  var T = VSS.templates || (typeof require !== 'undefined' ? require('./templates.js') : null);
  var terms = VSS.terms || (typeof require !== 'undefined' ? require('./terms.js') : null);

  var SPEAKERS = ['VET', 'OWNER', 'STAFF', 'MIXED', 'UNKNOWN'];

  function buildSchema() {
    return {
      type: 'object',
      additionalProperties: false,
      required: ['segments', 'corrections', 'items'],
      properties: {
        segments: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            required: ['id', 'speaker', 'offtopic'],
            properties: {
              id: { type: 'string' },
              speaker: { type: 'string', enum: SPEAKERS },
              offtopic: { type: 'boolean' }
            }
          }
        },
        corrections: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            required: ['segment_id', 'from', 'to', 'reason'],
            properties: {
              segment_id: { type: 'string' },
              from: { type: 'string' },
              to: { type: 'string' },
              reason: { type: 'string' }
            }
          }
        },
        items: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            required: ['field', 'text', 'segment_ids', 'confidence', 'note'],
            properties: {
              field: { type: 'string', enum: Object.keys(T.FIELDS) },
              text: { type: 'string' },
              segment_ids: { type: 'array', items: { type: 'string' } },
              confidence: { type: 'string', enum: ['high', 'low'] },
              note: { type: 'string' }
            }
          }
        }
      }
    };
  }

  // system は全診察で同一（プロンプトキャッシュが効くよう、患者ごとに変わる情報は入れない）
  function buildSystemPrompt() {
    var fieldLines = Object.keys(T.FIELDS).map(function (k) {
      var f = T.FIELDS[k];
      return '- ' + k + '（[' + (f.section === 'TX' ? '処置・処方・費用' : f.section) + '] ' + f.label + '）: ' + f.guide;
    }).join('\n');
    return [
      'あなたは動物病院の獣医師のカルテ作成を手伝うアシスタントです。',
      '入力は診察室などの録音を区間ごとに文字起こししたものです。各行は「[区間ID 開始-終了] 本文」の形です。音声認識の誤りを含みます。',
      '',
      '# やること（JSONで返す）',
      '1. segments: 全区間について、主な話者（VET=獣医師, OWNER=ご家族, STAFF=スタッフ, MIXED=複数が混在, UNKNOWN=判断できない）と、診療と関係のない雑談なら offtopic=true を付ける。',
      '2. corrections: 音声認識の誤変換と判断できる語だけを挙げる。from は該当区間に実在する文字列をそのまま、to は正しい語。言い回しの修正や要約はしない。下の「誤変換の例」も参考にする。',
      '3. items: カルテの各欄に入れる内容。1項目1事実で短く書き、根拠になった区間IDを segment_ids に必ず入れる。',
      '',
      '# items の厳守事項',
      '- 会話で明示された事実だけを書く。推測・一般論・「異常なし」などの補完は禁止。言及のない欄は作らない。',
      '- 「〜した」「〜を実施」は、会話で実際に行われたと分かる場合だけ。「〜が必要」「〜しましょう」は計画（plan）であって実施ではない。',
      '- 体重・体温・心拍数などの測定値は、誰が言っても O の欄（bw/temp/hr/rr）に入れる。',
      '- 投薬や処置を続ける・変える・検討するという方針は plan に入れる。history（S）にはご家族が報告した症状・経過・自宅での様子だけを入れる。',
      '- assessment は診断名・鑑別・病態評価だけ。何をするかは plan に書く。',
      '- 雑談（offtopic）の区間からは項目を作らない。',
      '- 誤変換を直した後の正しい語で書く。数値は聞こえた通りに保ち、単位を付ける。',
      '- 行頭に「・」「■」などの記号を付けない。「」で強調しない。',
      '- 聞き取りが不確か、数値が動物種として不自然、話者の判断が怪しい、訂正に頼っている、などの場合は confidence を low にし、note に理由を短く書く。それ以外は note を空文字にする。',
      '- 指定されたテンプレートで使える欄（field）以外は使わない。',
      '',
      '# 欄（field）の定義',
      fieldLines,
      '',
      '# 誤変換の例（文脈に合うときだけ訂正する）',
      terms.CONTEXT_HINTS.map(function (h) { return '- ' + h; }).join('\n')
    ].join('\n');
  }

  function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
  }

  function buildUserContent(opts) {
    var tpl = T.TEMPLATES[opts.templateId] || T.TEMPLATES.soap;
    var lines = [];
    lines.push('# テンプレート: ' + tpl.label);
    lines.push(tpl.note);
    lines.push('使える欄: ' + tpl.fields.join(', '));
    if (opts.species) lines.push('動物種（推定）: ' + opts.species);
    if (opts.patientInfo) {
      lines.push('');
      lines.push('# 患者情報（受付で入力。氏名・動物名の表記はこれを正とする）');
      lines.push(opts.patientInfo);
    }
    var custom = terms.parseCustomDict(opts.customDict).keywords;
    if (custom.length) lines.push('院内でよく使う語: ' + custom.slice(0, 80).join('、'));
    lines.push('');
    lines.push('# 文字起こし');
    opts.segments.forEach(function (s) {
      lines.push('[' + s.id + ' ' + fmtTime(s.start) + '-' + fmtTime(s.end) + '] ' + (s.text || ''));
    });
    return lines.join('\n');
  }

  // LLM出力を検証して Extraction に整える。返した内容をそのまま信用しない。
  function validate(raw, segments, templateId) {
    var tpl = T.TEMPLATES[templateId] || T.TEMPLATES.soap;
    var segIds = {};
    segments.forEach(function (s) { segIds[s.id] = true; });
    var warnings = [];

    var speakers = {}, offtopic = {};
    (raw && Array.isArray(raw.segments) ? raw.segments : []).forEach(function (s) {
      if (!s || !segIds[s.id]) return;
      speakers[s.id] = SPEAKERS.indexOf(s.speaker) !== -1 ? s.speaker : 'UNKNOWN';
      offtopic[s.id] = !!s.offtopic;
    });

    var items = [];
    var dropped = 0;
    (raw && Array.isArray(raw.items) ? raw.items : []).forEach(function (it) {
      if (!it || typeof it.text !== 'string') return;
      var text = it.text.replace(/^[\s・▪■\-*]+/, '').replace(/\s+$/, '');
      if (!text) return;
      if (!T.FIELDS[it.field] || tpl.fields.indexOf(it.field) === -1) { dropped++; return; }
      var ids = (Array.isArray(it.segment_ids) ? it.segment_ids : []).filter(function (id) { return segIds[id]; });
      var conf = it.confidence === 'low' ? 'low' : 'high';
      var note = typeof it.note === 'string' ? it.note.trim() : '';
      if (!ids.length) { conf = 'low'; note = note || '根拠の区間が示されていません'; }
      var excluded = false;
      if (ids.length && ids.every(function (id) { return offtopic[id]; })) {
        // 雑談の区間だけが根拠 → カルテには入れず、要確認リストにだけ出す
        excluded = true; conf = 'low'; note = '雑談と判定した区間だけが根拠のため、カルテから除外しました';
      }
      items.push({ field: it.field, text: text, segment_ids: ids, confidence: conf, note: note, excluded: excluded });
    });
    if (dropped) warnings.push('このテンプレートにない欄の内容を' + dropped + '件除外しました');

    return {
      items: items,
      speakers: speakers,
      offtopic: offtopic,
      suggestedCorrections: (raw && Array.isArray(raw.corrections)) ? raw.corrections : [],
      warnings: warnings
    };
  }

  // callJson(system, user, schema) -> Promise<object>（app.js の callLLMJson を渡す）
  async function extract(opts, callJson) {
    var schema = buildSchema();
    var raw = await callJson(buildSystemPrompt(), buildUserContent(opts), schema);
    return validate(raw, opts.segments, opts.templateId);
  }

  VSS.extract = {
    SPEAKERS: SPEAKERS,
    buildSchema: buildSchema,
    buildSystemPrompt: buildSystemPrompt,
    buildUserContent: buildUserContent,
    validate: validate,
    extract: extract,
    fmtTime: fmtTime
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = VSS.extract;
})(typeof globalThis !== 'undefined' ? globalThis : this);
