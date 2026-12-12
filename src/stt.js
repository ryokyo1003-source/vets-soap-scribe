// VSS v4 — 音声認識（OpenAI Audio Transcriptions API）
// 既定は gpt-transcribe（languages[]=ja と keywords[] で専門用語を渡す）。
// whisper-1 / gpt-4o 系の文字起こしモデルは OpenAI の告知で 2027-02-26 に提供終了予定のため、whisper-1 は予備としてのみ残す。
// 録音は無音の切れ目で短い区間に分けてあるので、区間ごとに送れば時刻が分かる（このAPIは時刻を返さない）。
(function (root) {
  'use strict';
  var VSS = root.VSS = root.VSS || {};
  var terms = VSS.terms || (typeof require !== 'undefined' ? require('./terms.js') : null);

  var ENDPOINT = 'https://api.openai.com/v1/audio/transcriptions';
  var PROMPT = '動物病院の診察室での、獣医師とご家族の会話です。';

  // useKeywords=false のときは用語リストを付けない（用語リストが原因で断られた場合の再送用）
  function buildForm(blob, model, customDict, useKeywords) {
    var fd = new FormData();
    fd.append('file', blob, 'audio.webm');
    fd.append('model', model);
    if (model === 'whisper-1') {
      // whisper-1 は keywords 非対応。用語を prompt に詰めると無音区間で羅列が出力されるため、短い文脈だけ渡す。
      fd.append('language', 'ja');
      fd.append('temperature', '0');
      fd.append('prompt', PROMPT + '用語例：' + terms.sttKeywords(customDict, 25).join('、'));
    } else {
      fd.append('languages[]', 'ja');
      fd.append('prompt', PROMPT);
      if (useKeywords !== false) terms.sttKeywords(customDict, 100).forEach(function (k) { fd.append('keywords[]', k); });
    }
    return fd;
  }

  // fetchFn は app.js の fetchWithTimeout（キャンセル対応）を渡す
  async function transcribeOne(blob, opts) {
    var res = await opts.fetchFn(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + opts.apiKey },
      body: buildForm(blob, opts.model, opts.customDict, opts.useKeywords)
    }, 120000);
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.error) {
      var err = new Error('音声認識(' + opts.model + '): ' + ((data.error && data.error.message) || ('HTTP ' + res.status)));
      err.status = res.status;
      throw err;
    }
    return typeof data.text === 'string' ? data.text : '';
  }

  // モデル名やパラメータが受け付けられない（未提供・名称変更など）ときの判定
  function isModelProblem(err) {
    return (err.status === 400 || err.status === 404) && /model|keywords?|languages|prompt|parameter|unsupported|not found|does not exist/i.test(err.message);
  }
  function isKeywordProblem(err) {
    return err.status === 400 && /keyword|prompt|too (many|long)|length|limit/i.test(err.message);
  }

  // chunks: [{blob, start, end}] → texts（同じ順）。並列数を制限して送る。
  // 断られたときの順番: ① 用語リスト付き → ② 用語リストなし（同じモデル）→ ③ whisper-1
  async function transcribeAll(chunks, opts, onProgress) {
    var model = opts.model || 'gpt-transcribe';
    var useKeywords = true;
    var warnings = [];
    var results = new Array(chunks.length);
    var next = 0, done = 0;
    var limit = Math.max(1, opts.concurrency || 4);

    function one(blob) {
      return transcribeOne(blob, { apiKey: opts.apiKey, model: model, customDict: opts.customDict, fetchFn: opts.fetchFn, useKeywords: useKeywords });
    }

    async function withFallback(blob) {
      for (var attempt = 0; attempt < 3; attempt++) {
        var usedModel = model, usedKeywords = useKeywords;
        try {
          return await one(blob);
        } catch (e) {
          if (!isModelProblem(e)) throw e;
          // 並列で送っている別の区間がすでに切り替えていれば、そのまま新しい設定で送り直す
          if (usedModel !== model || usedKeywords !== useKeywords) continue;
          if (model !== 'whisper-1' && useKeywords && isKeywordProblem(e)) {
            useKeywords = false;
            warnings.push('用語リストが受け付けられなかったため、用語リストなしで文字起こししました（' + e.message + '）');
          } else if (model !== 'whisper-1') {
            warnings.push(model + ' が使えなかったため whisper-1 で文字起こししました（' + e.message + '）');
            model = 'whisper-1';
          } else {
            throw e;
          }
        }
      }
      return one(blob);
    }

    async function worker() {
      while (next < chunks.length) {
        var i = next++;
        results[i] = await withFallback(chunks[i].blob);
        done++;
        if (onProgress) onProgress(done, chunks.length);
      }
    }
    var workers = [];
    for (var w = 0; w < Math.min(limit, chunks.length); w++) workers.push(worker());
    await Promise.all(workers);
    return { texts: results, warnings: warnings, model: model, keywords: useKeywords };
  }

  VSS.stt = { buildForm: buildForm, transcribeOne: transcribeOne, transcribeAll: transcribeAll, isModelProblem: isModelProblem, isKeywordProblem: isKeywordProblem };
  if (typeof module !== 'undefined' && module.exports) module.exports = VSS.stt;
})(typeof globalThis !== 'undefined' ? globalThis : this);
