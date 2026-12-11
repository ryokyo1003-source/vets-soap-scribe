// VSS v4 — 録音区間 → 文字起こし → 訂正 → 抽出 → 整形 の流れをまとめる
// 外部APIを呼ぶ部分（transcribe / callJson）は引数で受け取るので、Node のテストでは差し替えられる。
(function (root) {
  'use strict';
  var VSS = root.VSS = root.VSS || {};
  function dep(name, file) { return VSS[name] || (typeof require !== 'undefined' ? require(file) : null); }
  var C = dep('correct', './correct.js');
  var E = dep('extract', './extract.js');
  var R = dep('render', './render.js');
  var T = dep('templates', './templates.js');

  function segId(n) { return 's' + String(n).padStart(4, '0'); }

  // 文字起こし結果を Segment にする。prev（追記録音の場合の既存区間）があれば ID と時刻を続きにする。
  function buildSegments(chunks, texts, prev, customDict) {
    var segments = (prev || []).map(function (s) { return Object.assign({}, s); });
    var offset = segments.length ? segments[segments.length - 1].end : 0;
    var warnings = [];
    chunks.forEach(function (c, i) {
      var seg = {
        id: segId(segments.length + 1),
        start: offset + c.start,
        end: offset + c.end,
        raw_text: (texts[i] || '').trim(),
        text: '',
        chunk_index: i,
        take: c.take || 1
      };
      warnings = warnings.concat(C.cleanSegment(seg, customDict));
      segments.push(seg);
    });
    return { segments: segments, warnings: warnings };
  }

  // transcript: { segments, corrections, warnings }（前回分を含む全体）
  async function process(input, deps) {
    var customDict = input.customDict || '';
    var built = buildSegments(input.chunks, input.texts, input.prevSegments, customDict);
    var segments = built.segments;
    var warnings = (input.warnings || []).concat(built.warnings.map(function (w) { return w.segment_id + ': ' + w.message; }));

    // 前回の訂正を引き継ぐ（追記録音時）＋ 新しい区間に辞書訂正を適用
    var corrections = (input.prevCorrections || []).slice();
    var fresh = segments.slice((input.prevSegments || []).length);
    corrections = corrections.concat(C.applyFixed(fresh, customDict));

    var speech = segments.filter(function (s) { return s.text.replace(/[\s。、．・…]/g, '').length > 0; });
    if (speech.map(function (s) { return s.text; }).join('').replace(/[\s。、．・…]/g, '').length < 10) {
      var e = new Error('音声をほとんど聞き取れませんでした。マイクに音声が入っていない可能性があります。');
      e.code = 'NO_SPEECH';
      throw e;
    }

    var species = input.species || T.detectSpecies((input.patientInfo || '') + '\n' + speech.map(function (s) { return s.text; }).join(''));
    var extraction = await E.extract({
      templateId: input.templateId,
      species: species,
      patientInfo: input.patientInfo,
      customDict: customDict,
      segments: speech
    }, deps.callJson);

    var sug = C.applySuggested(segments, extraction.suggestedCorrections);
    corrections = corrections.concat(sug.applied);
    warnings = warnings.concat(extraction.warnings);

    return {
      transcript: { segments: segments, corrections: corrections },
      extraction: extraction,
      species: species,
      soap_text: R.renderSoapText(extraction, input.templateId),
      full_log: R.renderFullLog(segments, extraction),
      missing: R.computeMissing(extraction, input.templateId, species),
      sanity: R.sanityChecks(extraction, species),
      lowConfidence: R.lowConfidence(extraction),
      warnings: warnings
    };
  }

  VSS.pipeline = { buildSegments: buildSegments, process: process, segId: segId };
  if (typeof module !== 'undefined' && module.exports) module.exports = VSS.pipeline;
})(typeof globalThis !== 'undefined' ? globalThis : this);
