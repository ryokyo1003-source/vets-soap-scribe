// 画面の配線を確かめるテスト（ブラウザなし・jsdom使用、外部APIはすべて偽物に差し替え）
// 使い方: npm i jsdom を入れた環境で  node scripts/ui_smoke.cjs
// 実際の患者データは使わない。マイク・録音・API応答はすべて架空。
const path = require('path');
const fs = require('fs');
const { JSDOM, ResourceLoader } = require('jsdom');

// http://localhost/ 以下をリポジトリのファイルから読む
class LocalLoader extends ResourceLoader {
  fetch(url) {
    const p = path.join(root, new URL(url).pathname);
    return Promise.resolve(fs.readFileSync(p));
  }
}

const root = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, ok, info) {
  if (ok) { pass++; console.log('✓ ' + name); }
  else { fail++; console.log('✗ ' + name + (info ? '  → ' + info : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const calls = { stt: [], openai: [], anthropic: [] };
const sttTexts = [
  '今日はどうされましたか。昨日から3回吐いています。',
  '体重は12.4キロ、体温38.9度です。お腹を触ると少し痛がります。',
  '僧帽便の雑音はレバイン2分の6です。',
  '吐き気止めの注射をして、消化器サポートを少しずつあげてください。3日後に見せてください。'
];
let sttIdx = 0;

function mockExtraction(userContent, withAppend) {
  const ids = [...userContent.matchAll(/\[(s\d{4}) /g)].map((m) => m[1]);
  const first = ids[0], last = ids[ids.length - 1];
  const items = [
    { field: 'chief_complaint', text: '嘔吐', segment_ids: [first], confidence: 'high', note: '' },
    { field: 'vomiting', text: 'あり（昨日から3回）', segment_ids: [first], confidence: 'high', note: '' },
    { field: 'bw', text: '12.4 kg', segment_ids: [ids[1] || first], confidence: 'high', note: '' },
    { field: 'temp', text: '38.9℃', segment_ids: [ids[1] || first], confidence: 'high', note: '' },
    { field: 'murmur', text: 'Levine 2/6', segment_ids: [ids[2] || first], confidence: 'low', note: '僧帽弁か確認' },
    { field: 'assessment', text: '急性胃腸炎疑い', segment_ids: [ids[1] || first], confidence: 'high', note: '' },
    { field: 'plan', text: '消化器サポートを少量ずつ', segment_ids: [last], confidence: 'high', note: '' },
    { field: 'next_visit', text: '3日後', segment_ids: [last], confidence: 'high', note: '' },
    { field: 'treatment', text: '制吐剤 皮下注射', segment_ids: [last], confidence: 'high', note: '' }
  ];
  if (withAppend) items.push({ field: 'plan', text: '水は少しずつ与える', segment_ids: [last], confidence: 'high', note: '' });
  return {
    segments: ids.map((id) => ({ id, speaker: id === first ? 'MIXED' : 'VET', offtopic: false })),
    corrections: [],
    items
  };
}

function setup(window) {
  // マイク・録音の偽物
  let t0 = Date.now();
  window.navigator.mediaDevices = {
    getUserMedia: async () => ({
      getAudioTracks: () => [{ label: '架空マイク', stop() {} }],
      getTracks: () => [{ stop() {} }]
    }),
    enumerateDevices: async () => [],
    addEventListener() {}
  };
  class FakeRecorder {
    constructor() { this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      setTimeout(() => {
        this.ondataavailable && this.ondataavailable({ data: new window.Blob(['x'.repeat(3000)], { type: 'audio/webm' }) });
        this.onstop && this.onstop();
      }, 10);
    }
    static isTypeSupported() { return true; }
  }
  window.MediaRecorder = FakeRecorder;
  window.AudioContext = class {
    constructor() {
      if (window.__useWorklet) {
        const ctx = this;
        this.destination = {};
        this.audioWorklet = { addModule: async (u) => { window.__workletModule = u; } };
        window.__lastCtx = ctx;
      }
    }
    createMediaStreamSource() { return { connect(n) { if (n && n.port) window.__workletNode = n; } }; }
    createAnalyser() {
      return {
        fftSize: 1024,
        // 500ms 話す → 400ms 無音 を繰り返す
        getByteTimeDomainData(arr) {
          const speaking = ((Date.now() - t0) % 900) < 500;
          for (let i = 0; i < arr.length; i++) arr[i] = 128 + (speaking ? (i % 2 ? 40 : -40) : 0);
        }
      };
    }
    close() {}
  };
  window.AudioWorkletNode = class { constructor(ctx, name) { this.name = name; this.port = { onmessage: null }; } connect() {} };
  window.URL.createObjectURL = () => 'blob:fake';
  window.URL.revokeObjectURL = () => {};
  window.HTMLMediaElement.prototype.play = function () { window.__played = (window.__played || 0) + 1; return Promise.resolve(); };
  window.HTMLMediaElement.prototype.pause = function () {};
  window.confirm = () => true;
  window.indexedDB = { deleteDatabase() {} };

  // 外部APIの偽物
  window.fetch = async (url, opts) => {
    const json = (o, status = 200) => ({ ok: status < 400, status, json: async () => o });
    if (url.includes('/audio/transcriptions')) {
      const form = opts.body;
      calls.stt.push({ model: form.get('model'), keywords: form.getAll('keywords[]'), languages: form.getAll('languages[]') });
      return json({ text: sttTexts[sttIdx++ % sttTexts.length] });
    }
    const body = JSON.parse(opts.body);
    if (url.includes('api.openai.com/v1/chat/completions')) {
      calls.openai.push(body);
      if (body.response_format) {
        const user = body.messages[1].content;
        return json({ choices: [{ message: { content: JSON.stringify(mockExtraction(user, window.__append)) } }] });
      }
      return json({ choices: [{ message: { content: '{"issues":[]}' } }] }); // AIチェック: 指摘なし
    }
    if (url.includes('api.anthropic.com')) {
      calls.anthropic.push({ headers: opts.headers, body });
      if (body.output_config && body.output_config.format.schema.properties.ok) {
        return json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":"OK"}' }] });
      }
      if (body.output_config) {
        return json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(mockExtraction(body.messages[0].content, window.__append)) }] });
      }
      return json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"issues":[]}' }] });
    }
    throw new Error('想定外のURL: ' + url);
  };
}

(async () => {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf-8'), {
    url: 'http://localhost/index.html',
    runScripts: 'dangerously',
    resources: new LocalLoader(),
    pretendToBeVisual: true,
    beforeParse: setup
  });
  const w = dom.window;
  await new Promise((r) => w.addEventListener('load', r));
  await sleep(200);
  const $ = (id) => w.document.getElementById(id);

  check('v4の部品が読み込まれている', !!(w.VSS && w.VSS.pipeline && w.VSS.stt && w.VSS.templates));
  check('テンプレートが6種類選べる', $('modeSelect').options.length === 6);

  // 録音の区切りを短くしてテストする
  w.eval('CHUNK_MIN_MS = 300; CHUNK_SPLIT_SILENCE_MS = 200; CHUNK_MAX_MS = 1500;');

  // 設定
  $('settingsBtn').click();
  $('sApiKey').value = 'sk-test-dummy';
  $('sCustomDict').value = 'アポキル\n僧帽便→僧帽弁';
  $('saveSettingsBtn').click();
  check('設定: 音声認識モデルの既定は gpt-transcribe', w.localStorage.getItem('vss_stt_model') === 'gpt-transcribe');

  $('patientInfoInput').value = '9999-01 架空 ポチ（犬）';
  $('recStartBtn').click();
  await sleep(2600);
  $('recPauseBtn').click();
  await sleep(400);
  const clockAtPause = w.Recording.clockMs();
  await sleep(500);
  check('一時停止中は録音時計が進まない', Math.abs(w.Recording.clockMs() - clockAtPause) < 5);
  $('recResumeBtn').click();
  await sleep(1200);
  $('recStopBtn').click();
  for (let i = 0; i < 50 && $('resSoap').value === ''; i++) await sleep(100);

  const soap = $('resSoap').value;
  check('無音で区切られて複数区間になった', calls.stt.length >= 3, 'stt calls=' + calls.stt.length);
  check('文字起こしは gpt-transcribe・日本語指定・用語リスト付き',
    calls.stt[0] && calls.stt[0].model === 'gpt-transcribe' && calls.stt[0].languages[0] === 'ja' && calls.stt[0].keywords.includes('アポキル'));
  check('OpenAIの抽出は strict な json_schema', calls.openai[0] && calls.openai[0].response_format.json_schema.strict === true);
  check('カルテが表示された', /\[S\]/.test(soap) && /BW: 12\.4 kg/.test(soap), soap.slice(0, 200));
  check('辞書の訂正が会話ログに効いている', /僧帽弁/.test($('resFull').value) && !/僧帽便/.test($('resFull').value));
  const rows = w.document.querySelectorAll('#transcriptList .tr-seg');
  check('会話ログが区間ごとに出る', rows.length === calls.stt.length, rows.length + ' rows');
  const times = [...w.document.querySelectorAll('.tr-time')].map((b) => b.textContent);
  check('区間の時刻が増えていく', times.length > 1 && times[0] === '▶ 00:00' && times[times.length - 1] !== '▶ 00:00', times.join(','));
  w.document.querySelector('.tr-time').click();
  await sleep(50);
  check('時刻ボタンで音声を再生', w.__played === 1);
  check('訂正あり の印が出る', !!w.document.querySelector('.tr-fixed'));
  check('要確認が警告欄に出る', /要確認/.test($('missingWarning').textContent) && /僧帽弁か確認/.test($('missingWarning').textContent));
  check('本日のカルテに1件', w.Session.kartes.length === 1);

  // 追記録音
  const nBefore = calls.stt.length;
  w.__append = true;
  $('appendRecBtn').click();
  await sleep(1200);
  $('recStopBtn').click();
  for (let i = 0; i < 50 && !/水は少しずつ/.test($('resSoap').value); i++) await sleep(100);
  const k = w.Session.kartes[0];
  check('追記録音は同じカルテに足される', w.Session.kartes.length === 1 && k.takes === 2);
  check('追記分だけ新しく文字起こし', calls.stt.length > nBefore);
  check('追記後のカルテに追加内容', /水は少しずつ/.test($('resSoap').value));
  check('区間IDと音声の数がそろっている', k.audio.length === k.transcript.segments.length);
  const segs = k.transcript.segments;
  check('追記区間の時刻は前回の続き', segs[segs.length - 1].start >= segs[nBefore - 1].end - 0.01);
  check('カードに追記の印', /追記1/.test(w.document.querySelector('.visit-card').textContent));

  // Claude に切り替え
  w.localStorage.setItem('vss_llm_provider', 'claude');
  w.localStorage.setItem('vss_anthropic_key', 'sk-ant-test-dummy');
  w.__append = false;
  $('closeResultBtn').click();
  $('recStartBtn').click();
  await sleep(1200);
  $('recStopBtn').click();
  for (let i = 0; i < 50 && w.Session.kartes.length < 2; i++) await sleep(100);
  await sleep(200);
  const a = calls.anthropic.find((c) => c.body.output_config);
  check('Claude: 新しいAPIバージョンとモデル', a && a.headers['anthropic-version'] === '2026-10-21' && a.body.model === 'claude-opus-5-5');
  check('Claude: 構造化出力・effort medium・温度指定なし',
    a && a.body.output_config.format.type === 'json_schema' && a.body.output_config.effort === 'medium' && a.body.temperature === undefined);
  check('Claude: 断られたときの代替モデル指定あり', a && a.body.fallbacks === 'default' && a.headers['anthropic-beta'] === 'server-side-fallback-2026-07-01');
  check('Claude: 2件目のカルテができた', w.Session.kartes.length === 2);

  // 接続テスト（設定画面のボタン）
  $('settingsBtn').click();
  const nStt = calls.stt.length;
  $('connTestBtn').click();
  for (let i = 0; i < 50 && !/カルテ作成/.test($('connTestResult').textContent); i++) await sleep(100);
  const ct = $('connTestResult').textContent;
  check('接続テスト: 音声認識を確認', /✅ 音声認識: gpt-transcribe（用語リストあり）/.test(ct), ct);
  check('接続テスト: 診察と同じ用語リストで送る', calls.stt.length === nStt + 1 && calls.stt[nStt].keywords.length > 0);
  check('接続テスト: カルテ作成（Claude）を確認', /✅ カルテ作成: Claude Opus 5.5/.test(ct), ct);
  $('saveSettingsBtn').click();

  // AudioWorklet でのレベル計測（ウィンドウが裏でも間引かれない経路）
  w.__useWorklet = true;
  $('closeResultBtn').click();
  $('recStartBtn').click();
  await sleep(50);
  check('AudioWorklet を読み込む', w.__workletModule === 'src/level-worklet.js');
  const node = w.__workletNode;
  check('マイク入力を AudioWorklet につなぐ', !!(node && node.port));
  const before = w.State.audioSegments.length;
  if (node && node.port.onmessage) {
    // 話す 2秒 → 無音 1秒（計測メッセージだけを送る。画面側のタイマーは止まっている扱い）
    for (let i = 0; i < 20; i++) node.port.onmessage({ data: { peak: 0.3, ms: 100 } });
    await sleep(w.eval('CHUNK_MIN_MS') + 50);
    for (let i = 0; i < 10; i++) node.port.onmessage({ data: { peak: 0.001, ms: 100 } });
    await sleep(100);
  }
  check('AudioWorklet の計測だけで無音の区切りができる', w.State.audioSegments.length > before);
  check('区間のピークは AudioWorklet の値', w.State.audioSegments.length > before && w.State.audioSegments[before].peak >= 0.3);
  $('recStopBtn').click();
  await sleep(500);

  console.log('\n' + pass + ' 件成功 / ' + fail + ' 件失敗');
  dom.window.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
