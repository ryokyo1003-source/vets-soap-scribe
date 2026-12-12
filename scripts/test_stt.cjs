// 音声認識の送り直し順（用語リストあり → なし → whisper-1）を架空の応答で確かめる
// 実行: node scripts/test_stt.cjs
global.VSS = {};
require('../src/terms.js');
const stt = require('../src/stt.js');
let pass = 0, fail = 0;
function check(name, cond) { if (cond) { pass++; console.log('✅ ' + name); } else { fail++; console.log('❌ ' + name); } }

function fakeFetch(rule) {
  const log = [];
  const fn = async (url, init) => {
    const fd = init.body;
    const model = fd.get('model');
    const kw = fd.getAll('keywords[]').length;
    log.push({ model, kw });
    const r = rule(model, kw);
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
  fn.log = log;
  return fn;
}
const blob = new Blob(['x'], { type: 'audio/webm' });
const chunks = [0, 1, 2, 3, 4].map(i => ({ blob, start: i, end: i + 1 }));

(async () => {
  // 1) すべて通る
  let f = fakeFetch(() => ({ status: 200, body: { text: 'ok' } }));
  let r = await stt.transcribeAll(chunks, { apiKey: 'k', fetchFn: f }, null);
  check('通常は gpt-transcribe・用語リスト付き', r.model === 'gpt-transcribe' && r.keywords && f.log.every(x => x.kw > 0) && r.warnings.length === 0);

  // 2) 用語リストだけ断られる
  f = fakeFetch((m, kw) => kw > 0 ? { status: 400, body: { error: { message: "Too many keywords: maximum is 50" } } } : { status: 200, body: { text: 'ok' } });
  r = await stt.transcribeAll(chunks, { apiKey: 'k', fetchFn: f }, null);
  check('用語リストで断られたら、同じモデルで用語リストなしに切り替える', r.model === 'gpt-transcribe' && r.keywords === false && r.texts.every(t => t === 'ok'));
  check('その場合の注意は1件だけ', r.warnings.length === 1);

  // 3) モデル自体が使えない
  f = fakeFetch((m) => m === 'gpt-transcribe' ? { status: 404, body: { error: { message: "The model `gpt-transcribe` does not exist" } } } : { status: 200, body: { text: 'w' } });
  r = await stt.transcribeAll(chunks, { apiKey: 'k', fetchFn: f }, null);
  check('モデルが使えなければ whisper-1 に切り替える', r.model === 'whisper-1' && r.texts.every(t => t === 'w'));

  // 4) キーの誤りはそのままエラー
  f = fakeFetch(() => ({ status: 401, body: { error: { message: 'Incorrect API key provided' } } }));
  let err = null;
  try { await stt.transcribeAll(chunks, { apiKey: 'k', fetchFn: f }, null); } catch (e) { err = e; }
  check('キーの誤りは切り替えずにエラーにする', err && /Incorrect API key/.test(err.message));

  console.log(`\n${pass}件成功 / ${fail}件失敗`);
  process.exit(fail ? 1 : 0);
})();
