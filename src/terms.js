// VSS v4 — 用語辞書
// 1) STT_KEYWORDS: 文字起こしモデルに渡す専門用語（OpenAI gpt-transcribe の keywords[]）
// 2) FIXED_CORRECTIONS: 文脈に関係なく誤変換と断定できるもの → コードで機械的に置換し、訂正ログに残す
// 3) CONTEXT_HINTS: 文脈次第の誤変換 → 抽出LLMへのヒントとして渡し、LLMが返した訂正をコードで検証して適用
// 院内辞書（設定画面）: 1行1語。「誤→正」の形で書くと訂正、単語だけなら keywords に追加。
(function (root) {
  'use strict';
  var VSS = root.VSS = root.VSS || {};

  var STT_KEYWORDS = {
    '薬': ['アポキル','リブレラ','ソレンシア','シンパリカ','ネクスガード','セレニア','プレドニゾロン','ピモベンダン','フォルテコール','フロセミド','アモキシシリン','セファレキシン','ガバペンチン','リュープリン','レボリューション','クロミプラミン','メロキシカム','マロピタント'],
    '病名': ['歯肉炎','歯周病','口内炎','膵炎','外耳炎','膀胱炎','気管虚脱','僧帽弁閉鎖不全症','膝蓋骨脱臼','椎間板ヘルニア','慢性腎臓病','アトピー性皮膚炎','肥満細胞腫','糖尿病','天疱瘡','反応性過形成','前十字靭帯断裂'],
    'ワクチン': ['混合ワクチン','狂犬病','レプトスピラ','抗体価検査'],
    '処置': ['スケーリング','歯石除去','抜歯','皮下輸液','細胞診','スクレーピング','フィラリア検査','ネブライザー','点鼻','採血','点滴','去勢','避妊'],
    '解剖': ['僧帽弁','三尖弁','靭帯','涙管','盲腸便','そのう','総排泄腔','蝋膜'],
    '院内用語': ['ハバキ','絞扼'],
    'フード': ['ロイヤルカナン','ヒルズ','消化器サポート','腎臓サポート','ペレット','シード']
  };

  // 文脈に関係なく誤りと言える変換（音として一致し、正しい語以外に意味が通らないもの）
  var FIXED_CORRECTIONS = [
    { from: '僧帽便', to: '僧帽弁' },
    { from: '三尖便', to: '三尖弁' },
    { from: '前十字人体', to: '前十字靭帯' },
    { from: '前十字仁帯', to: '前十字靭帯' },
    { from: '反応性化形成', to: '反応性過形成' },
    { from: 'ウェブライザー', to: 'ネブライザー' },
    { from: 'エレモライザー', to: 'ネブライザー' },
    { from: '虚勢手術', to: '去勢手術' },
    { from: '避任', to: '避妊' },
    { from: 'リューブリン', to: 'リュープリン' },
    { from: 'リューブリング', to: 'リュープリン' },
    { from: 'デモリューション', to: 'レボリューション' },
    { from: 'でもリューション', to: 'レボリューション' },
    { from: 'クラミプラミン', to: 'クロミプラミン' }
  ];

  // 文脈で判断が必要な誤変換（LLMに判断させ、コードで実在確認してから適用）
  var CONTEXT_HINTS = [
    '便/べん → 弁（心臓・心雑音の話題のとき）',
    '人体/仁帯 → 靭帯（関節・跛行の話題のとき）',
    '検治 → 点鼻（鼻に薬を入れる話題のとき）',
    '毛虫腑/毛中部/盲腸分 → 盲腸便（ウサギの話題のとき）',
    '類幹/涙幹/流感 → 涙管（目・流涙の話題のとき）',
    '肺炎 → 歯肉炎（歯・口腔の話題のとき）',
    '鼻炎 → 膵炎（嘔吐・腹痛・消化器の話題のとき）',
    '胃石 → 歯石（スケーリング・歯科の話題のとき）',
    '虚勢 → 去勢、真っすい/マッスイ/間瀬 → 麻酔',
    '感想/幹層 → 肝臓、神蔵/人造 → 腎臓、非蔵 → 脾臓',
    '暴行 → 膀胱、採決 → 採血、天敵 → 点滴',
    '応答 → 嘔吐（吐く話題のとき）、応弾/横断 → 黄疸（肝臓の話題のとき）',
    '低酵素/定酵素/ていこうそ → 天疱瘡（皮膚・自己免疫の話題のとき）',
    'こうやく → 絞扼（締め付け・壊死・脚や尾の話題のとき。院内用語）',
    '鳥の場合: 発症/発生 → 発情、丹尿/短尿 → 多尿、散乱/参卵 → 産卵、肉ずり → 肉付き、シート → シード、津貝 → ツガイ'
  ];

  function parseCustomDict(text) {
    var keywords = [], corrections = [];
    String(text || '').split(/\r?\n/).forEach(function (line) {
      line = line.trim();
      if (!line || line.charAt(0) === '#') return;
      var m = line.match(/^(.+?)\s*(?:→|->|=>)\s*(.+)$/);
      if (m) {
        corrections.push({ from: m[1].trim(), to: m[2].trim() });
        keywords.push(m[2].trim());
      } else {
        keywords.push(line);
      }
    });
    return { keywords: keywords, corrections: corrections };
  }

  // keywords[] は1語1行。< > 改行を含むとリクエスト全体が拒否されるため除外する。
  // 上限は公式ドキュメントで確認できなかったため、安全側で100語に絞る（院内辞書を優先）。
  function sttKeywords(customDictText, limit) {
    limit = limit || 100;
    var custom = parseCustomDict(customDictText).keywords;
    var all = custom.slice();
    Object.keys(STT_KEYWORDS).forEach(function (k) { all = all.concat(STT_KEYWORDS[k]); });
    var seen = {}, out = [];
    all.forEach(function (t) {
      t = String(t).trim();
      if (!t || /[<>\r\n]/.test(t) || seen[t]) return;
      seen[t] = true;
      out.push(t);
    });
    return out.slice(0, limit);
  }

  function allTerms(customDictText) {
    var all = parseCustomDict(customDictText).keywords;
    Object.keys(STT_KEYWORDS).forEach(function (k) { all = all.concat(STT_KEYWORDS[k]); });
    return all;
  }

  VSS.terms = {
    STT_KEYWORDS: STT_KEYWORDS,
    FIXED_CORRECTIONS: FIXED_CORRECTIONS,
    CONTEXT_HINTS: CONTEXT_HINTS,
    parseCustomDict: parseCustomDict,
    sttKeywords: sttKeywords,
    allTerms: allTerms
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = VSS.terms;
})(typeof globalThis !== 'undefined' ? globalThis : this);
