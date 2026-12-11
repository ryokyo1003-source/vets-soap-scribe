// VSS v4 — 文字起こしの後処理と訂正
// 方針: 文字起こし（segments）はLLMに書き直させない。訂正は「どの区間の何を何に変えたか」の差分として持ち、
//       適用はコードが行う。元の文字（raw_text）は残すので、画面でいつでも見比べられる。
(function (root) {
  'use strict';
  var VSS = root.VSS = root.VSS || {};
  var terms = VSS.terms || (typeof require !== 'undefined' ? require('./terms.js') : null);

  // 無音・小音量の区間で、文字起こしモデルが用語リスト（prompt/keywords）をそのまま出力する現象への対策。
  // 2種類以上の辞書用語が並び、文の6割以上が用語で占められていたら会話ではないと判断して除去する。
  function stripPromptEcho(text, customDict) {
    if (!text) return { text: '', removed: 0 };
    var list = terms.allTerms(customDict).filter(function (t) { return t.length >= 2; });
    var removed = 0;
    var out = text.split('\n').map(function (line) {
      var sentences = line.split(/(?<=[。．！!？?])/);
      return sentences.filter(function (s) {
        var content = s.replace(/[\s。．、，,.！!？?：:・「」『』()（）]/g, '');
        if (content.length < 6) return true;
        var matched = 0, distinct = 0;
        list.forEach(function (t) {
          var idx = 0, found = false;
          while ((idx = s.indexOf(t, idx)) !== -1) { matched += t.length; idx += t.length; found = true; }
          if (found) distinct++;
        });
        if (distinct >= 2 && matched / content.length >= 0.6) { removed++; return false; }
        return true;
      }).join('');
    }).join('\n').trim();
    return { text: out, removed: removed };
  }

  // 同一フレーズ（1〜30文字）が5回以上連続していたら1回に圧縮
  function collapseRepeats(text) {
    if (!text) return text || '';
    return text.replace(/([\s\S]{1,30}?)\1{4,}/g, '$1');
  }

  // 動画配信由来の定型句（無音区間で出やすい）
  var NOISE_PHRASES = [/ご視聴ありがとうございました。?/g, /チャンネル登録(よろしく)?お願いします。?/g, /字幕(は|作成|制作).{0,15}/g];

  // 1区間分の生テキストを掃除する。warnings は区間IDつきで返す。
  function cleanSegment(seg, customDict) {
    var warnings = [];
    var t = seg.raw_text || '';
    NOISE_PHRASES.forEach(function (re) { t = t.replace(re, ''); });
    var echo = stripPromptEcho(t, customDict);
    if (echo.removed) warnings.push({ segment_id: seg.id, kind: 'echo', message: '用語の羅列（' + echo.removed + '文）を会話ではないと判断して除去しました' });
    t = echo.text;
    var collapsed = collapseRepeats(t);
    if (collapsed.length < t.length * 0.6) warnings.push({ segment_id: seg.id, kind: 'repeat', message: '同じ言葉の繰り返しを圧縮しました（聞き取れていない可能性があります）' });
    seg.text = collapsed.trim();
    return warnings;
  }

  function replaceAll(s, from, to) { return s.split(from).join(to); }

  // 確定的な誤変換（辞書）を全区間に適用。院内辞書の「誤→正」も含む。
  function applyFixed(segments, customDict) {
    var list = terms.FIXED_CORRECTIONS.concat(terms.parseCustomDict(customDict).corrections);
    var corrections = [];
    segments.forEach(function (seg) {
      list.forEach(function (c) {
        if (!c.from || c.from === c.to) return;
        if (seg.text.indexOf(c.from) !== -1) {
          seg.text = replaceAll(seg.text, c.from, c.to);
          corrections.push({ segment_id: seg.id, from: c.from, to: c.to, reason: 'dict', note: '辞書' });
        }
      });
    });
    return corrections;
  }

  // LLMが提案した訂正を検証して適用する。
  // 実在しない区間・その区間に存在しない語・長すぎる置換は採用しない（書き換えの暴走を防ぐ）。
  function applySuggested(segments, suggestions) {
    var byId = {};
    segments.forEach(function (s) { byId[s.id] = s; });
    var applied = [], rejected = [];
    (suggestions || []).forEach(function (c) {
      var seg = byId[c.segment_id];
      var from = String(c.from || ''), to = String(c.to || '');
      var ok = seg && from && from !== to && from.length <= 20 && to.length <= 30 && seg.text.indexOf(from) !== -1;
      if (!ok) { rejected.push(c); return; }
      seg.text = replaceAll(seg.text, from, to);
      applied.push({ segment_id: seg.id, from: from, to: to, reason: 'llm', note: String(c.reason || '') });
    });
    return { applied: applied, rejected: rejected };
  }

  VSS.correct = {
    stripPromptEcho: stripPromptEcho,
    collapseRepeats: collapseRepeats,
    cleanSegment: cleanSegment,
    applyFixed: applyFixed,
    applySuggested: applySuggested
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = VSS.correct;
})(typeof globalThis !== 'undefined' ? globalThis : this);
