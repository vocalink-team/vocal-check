'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const A = require('./analysis.js');

const RATE = 44100;
const make = (sec, fn, rate = RATE) => Float32Array.from({ length: Math.round(sec * rate) }, (_, i) => fn(i / rate, i));
const sine = (amp, freq = 440) => (t) => amp * Math.sin(2 * Math.PI * freq * t);
const run = (channels, extra = {}) => A.analyze({ channels, sampleRate: RATE, sourceSampleRate: RATE, ...extra });
const status = (result, id) => result.checks.find((c) => c.id === id).status;
const near = (actual, expected, tolerance) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} は ${expected}±${tolerance} の範囲外`);

test('無音：音量不足と無音を注意にする', () => {
  const r = run([new Float32Array(RATE * 5)]);
  assert.equal(r.metrics.peakDb, -Infinity);
  assert.equal(r.metrics.silenceRatio, 1);
  assert.equal(r.metrics.leadSilenceSec, 5);
  for (const id of ['peak', 'rms', 'leadSilence', 'trailSilence', 'silenceRatio']) assert.equal(status(r, id), 'warn', id);
  assert.equal(status(r, 'clipping'), 'ok');
  assert.equal(status(r, 'noiseFloor'), 'na');
  assert.equal(r.overall.label, '注意あり');
});

test('正弦波：ピークとRMSが理論値と一致する', () => {
  const r = run([make(3, sine(0.25))]);
  near(r.metrics.peakDb, -12.04, 0.01);
  near(r.metrics.rmsDb, -15.05, 0.01);
  near(r.metrics.dcOffset, 0, 1e-4);
  const ok = run([make(3, sine(0.3))]);
  for (const id of ['peak', 'rms', 'clipping', 'dcOffset', 'leadSilence', 'trailSilence', 'silenceRatio', 'sampleRate']) assert.equal(status(ok, id), 'ok', id);
});

test('正弦波だけ（静かな区間なし）：ノイズ推定の信頼度が低いと説明する', () => {
  const r = run([make(3, sine(0.3))]);
  assert.equal(r.metrics.noiseFloorReliable, false);
  assert.equal(status(r, 'noiseFloor'), 'warn');
  assert.match(r.checks.find((c) => c.id === 'noiseFloor').reason, /歌声の音量を拾っている可能性/);
});

test('クリッピング：要確認になり、数と位置が分かる', () => {
  const data = make(3, (t) => (t >= 1 && t < 1.5 ? Math.max(-1, Math.min(1, sine(1.5)(t))) : sine(0.3)(t)));
  const r = run([data]);
  assert.equal(r.metrics.clippedSamples, data.filter((v) => Math.abs(v) >= 1).length);
  assert.equal(r.metrics.clipRegionCount, 1);
  near(r.metrics.clipRegions[0].start, 1, 0.05);
  near(r.metrics.clipRegions[0].end, 1.5, 0.05);
  assert.equal(status(r, 'clipping'), 'bad');
  assert.equal(status(r, 'peak'), 'bad');
  assert.equal(r.overall.label, '要確認あり');
});

test('クリッピング：1サンプルでも要確認。16bitの最大値も到達とみなす', () => {
  for (const v of [1, -1, 32767 / 32768]) {
    const data = make(1, sine(0.3));
    data[1000] = v;
    const r = run([data]);
    assert.equal(r.metrics.clippedSamples, 1);
    assert.equal(status(r, 'clipping'), 'bad');
  }
});

test('DCオフセット：0.01超を注意にする。向きは問わない', () => {
  for (const dc of [0.05, -0.05]) {
    const r = run([make(3, (t) => sine(0.3)(t) + dc)]);
    near(r.metrics.dcOffset, dc, 1e-3);
    assert.equal(status(r, 'dcOffset'), 'warn');
  }
  assert.equal(status(run([make(3, (t) => sine(0.3)(t) + 0.005)]), 'dcOffset'), 'ok');
});

test('DCオフセットがあっても、無音は無音として数える', () => {
  assert.equal(run([make(3, () => 0.05)]).metrics.silenceRatio, 1);
});

test('冒頭・末尾の無音：2秒ちょうどはOK、超えると注意', () => {
  const at = (lead, trail) => run([make(lead + 5 + trail, (t) => (t >= lead && t < lead + 5 ? sine(0.3)(t) : 0))]);
  const exact = at(2, 2);
  near(exact.metrics.leadSilenceSec, 2, 1e-6);
  assert.equal(status(exact, 'leadSilence'), 'ok');
  assert.equal(status(exact, 'trailSilence'), 'ok');
  const over = at(2.2, 0.5);
  assert.equal(status(over, 'leadSilence'), 'warn');
  assert.equal(status(over, 'trailSilence'), 'ok');
});

test('ノイズフロア：静かな区間のRMSを推定する', () => {
  const r = run([make(5, (t, i) => (t < 1 ? (i % 2 ? 0.01 : -0.01) : sine(0.3)(t)))]);
  near(r.metrics.noiseFloorDb, -40, 0.1);
  assert.equal(r.metrics.noiseFloorReliable, true);
  assert.equal(status(r, 'noiseFloor'), 'warn');
});

test('ノイズフロア：歌以外を編集で無音にした録音では、歌声をノイズと誤認しない', () => {
  const r = run([make(5, (t) => (t % 1 < 0.2 ? 0 : sine(0.3)(t)))]);
  assert.equal(status(r, 'noiseFloor'), 'na');
});

test('ステレオ：同相はOK、逆相は要確認、片側だけは注意', () => {
  const l = make(2, sine(0.3)), inverted = l.map((v) => -v), quiet = l.map((v) => v / 2);
  const same = run([l, l]);
  near(same.metrics.stereo.phaseCorrelation, 1, 1e-9);
  assert.equal(status(same, 'phase'), 'ok');
  assert.equal(status(same, 'balance'), 'ok');
  const opposite = run([l, inverted]);
  near(opposite.metrics.stereo.phaseCorrelation, -1, 1e-9);
  assert.equal(status(opposite, 'phase'), 'bad');
  const uneven = run([l, quiet]);
  near(uneven.metrics.stereo.balanceDb, 6.02, 0.01);
  assert.equal(status(uneven, 'balance'), 'warn');
  const oneSide = run([l, new Float32Array(l.length)]);
  assert.equal(status(oneSide, 'balance'), 'warn');
  assert.equal(status(oneSide, 'phase'), 'na');
  assert.equal(status(run([l]), 'phase'), 'na');
});

test('判定基準の境界値', () => {
  const base = A.measure([make(1, sine(0.3))], RATE);
  const judged = (id, metrics, info = {}) => A.judge({ ...base, ...metrics }, { sampleRate: RATE, channels: 1, ...info }).find((c) => c.id === id).status;
  const cases = [
    ['peak', 'peakDb', [[-0.29, 'bad'], [-0.3, 'ok'], [-12, 'ok'], [-12.01, 'warn']]],
    ['rms', 'rmsDb', [[-11.99, 'warn'], [-12, 'ok'], [-35, 'ok'], [-35.01, 'warn']]],
    ['silenceRatio', 'silenceRatio', [[0.4, 'ok'], [0.401, 'warn']]],
    ['dcOffset', 'dcOffset', [[0.01, 'ok'], [-0.0101, 'warn']]],
    ['noiseFloor', 'noiseFloorDb', [[-45, 'ok'], [-44.99, 'warn']]]
  ];
  for (const [id, key, list] of cases) for (const [v, expected] of list) assert.equal(judged(id, { [key]: v }), expected, `${id} ${v}`);
  for (const [sampleRate, expected] of [[22050, 'warn'], [44099, 'warn'], [44100, 'ok'], [48000, 'ok'], [96000, 'ok']]) assert.equal(judged('sampleRate', {}, { sampleRate }), expected, String(sampleRate));
  for (const [phaseCorrelation, expected] of [[-0.01, 'bad'], [0, 'ok']]) assert.equal(judged('phase', { stereo: { balanceDb: 0, phaseCorrelation } }), expected);
});

test('サンプル3種類の総合判定', () => {
  const overall = (kind) => {
    const s = A.generateSample(kind);
    return A.analyze({ ...s, sourceSampleRate: s.sampleRate, sourceIsGenerated: true });
  };
  assert.equal(overall('normal').overall.label, '問題なし');
  const clipped = overall('clipped');
  assert.equal(clipped.overall.label, '要確認あり');
  assert.equal(status(clipped, 'clipping'), 'bad');
  assert.ok(clipped.metrics.clipRegionCount > 0);
  const noisy = overall('noisy');
  assert.equal(noisy.overall.label, '注意あり');
  for (const id of ['noiseFloor', 'silenceRatio', 'leadSilence', 'trailSilence']) assert.equal(status(noisy, id), 'warn', id);
});

test('壊れた値（NaN・無限大）が混ざっても、判定がNaNにならない', () => {
  const data = make(1, sine(0.3));
  data[10] = NaN; data[20] = Infinity;
  const r = run([data]);
  assert.ok(Number.isFinite(r.metrics.rmsDb));
  assert.equal(status(r, 'clipping'), 'bad');
});

test('空のデータはエラーにする', () => {
  assert.throws(() => run([]));
  assert.throws(() => run([new Float32Array(0)]));
});

test('ヘッダー：WAVのレートを読み、未知・途中で切れたデータでは止まらない', () => {
  const v = new DataView(new ArrayBuffer(60));
  const put = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  put(0, 'RIFF'); put(8, 'WAVE');
  put(12, 'JUNK'); v.setUint32(16, 4, true); // fmt の前に別のチャンクがあるWAV
  put(24, 'fmt '); v.setUint32(28, 16, true); v.setUint32(36, 22050, true);
  assert.deepEqual(A.readHeader(v.buffer), { format: 'WAV', sampleRate: 22050 });
  for (let n = 0; n < 60; n++) assert.doesNotThrow(() => A.readHeader(v.buffer.slice(0, n)));
  assert.deepEqual(A.readHeader(new TextEncoder().encode('これは音声ではありません').buffer), { format: null, sampleRate: null });
});

test('書き出し：テキストとJSON', () => {
  const s = A.generateSample('clipped');
  const r = A.analyze({ ...s, fileName: 'テスト.wav', fileSize: 1234 });
  const text = A.toText(r);
  assert.match(text, /VOCALINK VOCAL CHECK/);
  assert.match(text, /総合判定：要確認あり/);
  assert.match(text, /テスト\.wav/);
  assert.match(text, /直し方：/);
  assert.ok(text.includes(A.DISCLAIMER));
  const json = JSON.parse(JSON.stringify(A.toReport(r)));
  assert.equal(json.overall.status, 'bad');
  assert.equal(json.checks.length, 11);
});

test('波形データ：クリップした位置に印が付く', () => {
  const data = make(1, sine(0.3));
  data[Math.floor(data.length / 2)] = 1;
  const w = A.buildWaveform([data], 100);
  assert.deepEqual([...w.clipped].flatMap((c, i) => (c ? [i] : [])), [50]);
});

test('通信・外部読み込みをするコードがない', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  // 公式サイトとSiteGuardへの通常のリンクだけは許可する（押すまで通信しない）
  const html = read('index.html').replace(/<a [^>]*href="https:\/\/(www|siteguard)\.vocalink-team\.com\/[^"]*"/g, '<a');
  const all = [html, ...['style.css', 'app.js', 'site.js', 'analysis.js'].map(read)].join('\n');
  assert.doesNotMatch(all, /https?:\/\/|\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|@import|\bimport\s*\(|url\(/);
  assert.match(read('index.html'), /connect-src 'none'/);
  assert.match(read('index.html'), /script-src 'self' file:;/); // 配信元が追加する外部スクリプトも止める
});

// サーバーがCSSとJSを7日間ブラウザーに保存させるため、中身が変わったらURLの目印も変える
test('公開用：CSSとJSの ?v= が中身と一致している', () => {
  const { createHash } = require('node:crypto');
  const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  for (const name of ['style.css', 'analysis.js', 'app.js', 'site.js']) {
    const hash = createHash('sha256').update(fs.readFileSync(path.join(__dirname, name))).digest('hex').slice(0, 10);
    assert.ok(page.includes(`"${name}?v=${hash}"`), `index.html を ${name}?v=${hash} に更新してください`);
  }
});
