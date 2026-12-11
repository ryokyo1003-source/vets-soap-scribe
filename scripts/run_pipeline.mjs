// VSS v4 パイプラインのオフライン検証（APIは呼ばない。LLM応答は架空の固定データで代用）
// 使い方: node scripts/run_pipeline.mjs [tests/fixtures/xxx.json]
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const f of ['terms', 'templates', 'correct', 'extract', 'render', 'pipeline']) require(path.join(ROOT, 'src', f + '.js'));
const VSS = globalThis.VSS;

// app.js から Stock 整形部分（SOAP と coerceToText）だけを取り出して評価する
const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const soapSrc = appSrc.slice(appSrc.indexOf('var SOAP = {'), appSrc.indexOf('// リッチテキスト(HTML+プレーン)'));
const ctx = vm.createContext({ console });
vm.runInContext(soapSrc + '\nthis.SOAP = SOAP;', ctx);
const SOAP = ctx.SOAP;

let failed = 0;
function check(name, cond) { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) failed++; }

const fixturePath = process.argv[2] || path.join(ROOT, 'tests/fixtures/dog_vomiting.json');
const fx = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

// 1) スキーマが strict 構造化出力の条件を満たすか（全objectで additionalProperties:false、required に全プロパティ）
(function walk(node, where) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'object') {
    check('schema ' + where + ' additionalProperties=false', node.additionalProperties === false);
    check('schema ' + where + ' required=全プロパティ', JSON.stringify(Object.keys(node.properties).sort()) === JSON.stringify((node.required || []).slice().sort()));
    Object.entries(node.properties).forEach(([k, v]) => walk(v, where + '.' + k));
  }
  if (node.type === 'array') walk(node.items, where + '[]');
})(VSS.extract.buildSchema(), 'root');

// 2) パイプライン（LLMはモック）
let seenUser = '';
const result = await VSS.pipeline.process({
  chunks: fx.chunks.map(c => ({ start: c.start, end: c.end })),
  texts: fx.chunks.map(c => c.text),
  templateId: fx.templateId,
  patientInfo: fx.patientInfo,
  customDict: 'ハバキ\nけっかんにくしゅ→血管肉腫'
}, { callJson: async (sys, user, schema) => { seenUser = user; return fx.mockLLM; } });

const segs = result.transcript.segments;
check('用語の羅列（プロンプトエコー）を除去', segs[4].text === '' && segs[4].raw_text !== '');
check('除去した区間はLLMに渡さない', !/s0005/.test(seenUser));
check('辞書訂正 僧帽便→僧帽弁', /僧帽弁/.test(segs[2].text) && result.transcript.corrections.some(c => c.from === '僧帽便' && c.reason === 'dict'));
check('LLM訂正 鼻炎→膵炎 を適用', /膵炎/.test(segs[5].text) && !/鼻炎/.test(segs[5].text));
check('LLM訂正 応答→嘔吐 を適用', /嘔吐/.test(segs[1].text));
check('実在しない語の訂正は不採用', !result.transcript.corrections.some(c => c.from === '存在しない語'));
check('元の文字起こし(raw_text)は保持', /鼻炎/.test(segs[5].raw_text));
check('テンプレート外の欄は除外', !/このテンプレートでは使えない欄/.test(result.soap_text));
check('雑談区間だけが根拠の項目はカルテから除外し要確認に出す', !/駐車場/.test(result.soap_text) && result.lowConfidence.some(i => /駐車場/.test(i.text)));
check('動物種を推定（犬）', result.species === '犬');
check('必須欄の未記載なし', result.missing.length === 0);
check('要確認（confidence=low）を抽出', result.lowConfidence.some(i => i.field === 'assessment'));
check('会話ログに時刻と話者（推定）', /^\[00:31\] 獣医師（推定） /m.test(result.full_log));
check('会話ログに雑談の印', /［雑談］/.test(result.full_log));

// 3) Stock用プレーンテキスト
const d = new Date(2026, 11, 11); // 架空の日付
const stock = SOAP.formatForStock(result.soap_text, SOAP.stockDateLine(d).replace(/^\[|\]/g, ''));
check('日付行 [20261211]（金）', stock.startsWith('[20261211]（金）'));
check('バイタル行は ■ なしの1行', /^BW: 12\.4 kg　T: 38\.9℃$/m.test(stock));
check('S の項目に ■', /^■ 主訴：昨日からの嘔吐/m.test(stock));
check('食欲などの行は ■ なし', /^食欲：低下　元気：いつも通り　排便：普通　嘔吐：/m.test(stock));
check('Markdown記号を含まない', !/(^#{1,6} )|\*\*|```|^- /m.test(stock));
check('処置行は行頭記号なし（明細の誤認防止）', /^\[処置・処方・費用\]\n皮下輸液\nセレニア注射$/m.test(stock));
const html = SOAP.formatForStockHtml(result.soap_text, d);
check('HTML版は Stock の語彙（div/ul/li/hr）のみ', !/<(h\d|table|p)[ >]/.test(html) && /<ul><li>/.test(html));

// 4) 種別ごとの必須欄・数値チェック
const birdEx = { items: [{ field: 'bw', text: '13 kg', segment_ids: ['s0001'], confidence: 'high', note: '' }] };
check('鳥で BW 13kg は範囲外として警告', VSS.render.sanityChecks(birdEx, '鳥').length === 1);
const birdG = { items: [{ field: 'bw', text: '85 g', segment_ids: ['s0001'], confidence: 'high', note: '' }] };
check('鳥で BW 85g は警告なし', VSS.render.sanityChecks(birdG, '鳥').length === 0);
check('鳥は体温を必須にしない', VSS.templates.requiredFields('soap', '鳥').indexOf('temp') === -1);
check('手術テンプレの未記載（麻酔・術式）', VSS.render.computeMissing({ items: [{ field: 'bw', text: '4 kg' }] }, 'surgery', '猫').length === 2);
check('院内辞書の「誤→正」を解釈', VSS.terms.parseCustomDict('けっかんにくしゅ→血管肉腫').corrections[0].to === '血管肉腫');
check('keywords は最大100語・<>改行なし', VSS.terms.sttKeywords('a<b\nハバキ').every(k => !/[<>\n]/.test(k)) && VSS.terms.sttKeywords('').length <= 100);

const outDir = path.join(ROOT, 'tests/output');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'sample_stock.txt'), stock + '\n');
fs.writeFileSync(path.join(outDir, 'sample_full_log.txt'), result.full_log + '\n');
console.log('\n--- Stock貼り付け用（プレーンテキスト）---\n' + stock);
console.log('\n--- 会話ログ ---\n' + result.full_log);
console.log('\n要確認:', result.lowConfidence.map(i => i.label + '「' + i.text + '」' + (i.note ? '（' + i.note + '）' : '')).join(' / '));
console.log(failed ? `\n${failed} 件失敗` : '\nすべて成功');
process.exit(failed ? 1 : 0);
