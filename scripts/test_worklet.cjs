// AudioWorklet のレベル計測（src/level-worklet.js）を架空の音声で確かめる
// 実行: node scripts/test_worklet.cjs
const fs = require('fs'); const path = require('path'); const vm = require('vm');
let Proc = null; const msgs = [];
const ctx = {
  sampleRate: 48000,
  AudioWorkletProcessor: class { constructor() { this.port = { postMessage: (m) => msgs.push(m) }; } },
  registerProcessor: (name, cls) => { Proc = { name, cls }; }
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/level-worklet.js'), 'utf-8'), ctx);
let pass = 0, fail = 0;
const check = (n, c) => { c ? pass++ : fail++; console.log((c ? '✅ ' : '❌ ') + n); };
check('vss-level を登録', Proc && Proc.name === 'vss-level');
const p = new Proc.cls();
// 1秒分: 前半0.5秒は小さな音、途中の1ブロックだけ大きな音（間引きでは見落とす短い音）
for (let b = 0; b < 375; b++) {
  const ch = new Float32Array(128).fill(0.001);
  if (b === 100) ch[64] = -0.5;
  p.process([[ch]]);
}
check('約100msごとに送る', msgs.length >= 9 && msgs.length <= 10);
check('長さはほぼ100ms', Math.abs(msgs[0].ms - 100) < 3);
check('一瞬の大きな音も拾う（負の値も絶対値で）', msgs.some((m) => m.peak === 0.5));
check('静かな区間は小さい値', msgs[msgs.length - 1].peak < 0.01);
console.log(`\n${pass}件成功 / ${fail}件失敗`); process.exit(fail ? 1 : 0);
