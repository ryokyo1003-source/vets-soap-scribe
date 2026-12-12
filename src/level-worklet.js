// VSS v4 — マイク入力レベルの計測（AudioWorklet、音声処理スレッドで動く）
// すべてのサンプルを見て、約100msごとにその間のピークと長さを本体へ送る。
// 画面の setInterval はウィンドウが裏に回ると間引かれるが、こちらは間引かれないので
// 「話しているのに無音と判定して区間を捨てる」ことが起きない。
class VssLevelProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._peak = 0;
    this._frames = 0;
    this._report = Math.round(sampleRate / 10); // 約100ms
  }
  process(inputs) {
    var input = inputs[0];
    var ch = input && input[0];
    if (ch) {
      for (var i = 0; i < ch.length; i++) {
        var v = ch[i] < 0 ? -ch[i] : ch[i];
        if (v > this._peak) this._peak = v;
      }
      this._frames += ch.length;
    } else {
      this._frames += 128;
    }
    if (this._frames >= this._report) {
      this.port.postMessage({ peak: this._peak, ms: this._frames * 1000 / sampleRate });
      this._peak = 0;
      this._frames = 0;
    }
    return true;
  }
}
registerProcessor('vss-level', VssLevelProcessor);
