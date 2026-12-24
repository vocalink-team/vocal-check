/*
 * VOCALINK VOCAL CHECK - 解析ロジック
 * ブラウザでは window.VocalAnalysis、Node.js では require('./analysis.js') で使えます。
 * 画面（DOM）にも通信にも依存しません。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VocalAnalysis = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ===== 判定基準（ここを変えると画面の判定と説明文の両方に反映されます） ===== */
  const THRESHOLDS = Object.freeze({
    PEAK_MAX_DB: -0.3,            // これを超えると「要確認」
    PEAK_MIN_DB: -12,             // これ未満は「注意」
    CLIP_MAX_SAMPLES: 0,          // これを超えると「要確認」
    RMS_MIN_DB: -35,              // これ未満は「注意」
    RMS_MAX_DB: -12,              // これを超えると「注意」
    EDGE_SILENCE_MAX_SEC: 2,      // 冒頭・末尾それぞれ。これを超えると「注意」
    SILENCE_RATIO_MAX: 0.4,       // これを超えると「注意」
    SAMPLE_RATE_MIN: 44100,       // これ未満は「注意」
    SAMPLE_RATE_STANDARD_MAX: 48000, // これを超えても「OK」。補足文だけ変わる（独自設定）
    DC_OFFSET_MAX: 0.01,          // 絶対値がこれを超えると「注意」
    NOISE_FLOOR_MAX_DB: -45,      // これを超えると「注意」
    PHASE_CORRELATION_MIN: 0,     // これ未満は「要確認」
    BALANCE_MAX_DB: 3             // 左右差がこれを超えると「注意」（独自設定）
  });

  /* ===== 測定方法の設定 ===== */
  const SETTINGS = Object.freeze({
    // 16bitの正の最大値（32767/32768）以上を「0dBFS到達」とみなす
    CLIP_LEVEL: 32767 / 32768,
    WINDOW_SEC: 0.05,             // 無音・ノイズを調べる区間の長さ
    SILENCE_DB: -50,              // 区間のRMSがこれ未満なら「無音」
    DIGITAL_SILENCE_DB: -90,      // これ未満は編集で作られた無音とみなし、ノイズ推定から除く
    NOISE_PERCENTILE: 0.1,        // 静かなほうから10%の位置の区間をノイズフロアとみなす
    NOISE_MIN_CONTRAST_DB: 15,    // 大きい区間との差がこれ未満なら、推定の信頼度が低い
    MAX_CLIP_REGIONS: 200
  });

  const STATUS_LABELS = Object.freeze({ ok: 'OK', warn: '注意', bad: '要確認', na: '対象外' });
  const OVERALL_LABELS = Object.freeze({ ok: '問題なし', warn: '注意あり', bad: '要確認あり' });
  const DISCLAIMER = '判定は目安です。MIX師や依頼先の指定がある場合はそちらを優先してください。';

  const ampToDb = (a) => (a > 0 ? 20 * Math.log10(a) : -Infinity);
  const powerToDb = (p) => (p > 0 ? 10 * Math.log10(p) : -Infinity);

  /* ===== 測定 ===== */

  /**
   * @param {Float32Array[]} channels チャンネルごとの波形（-1〜1）
   * @param {number} sampleRate
   */
  function measure(channels, sampleRate) {
    if (!channels || !channels.length || !channels[0].length) throw new Error('音声データが空です');
    if (!(sampleRate > 0)) throw new Error('サンプリングレートが不正です');

    const length = channels[0].length;
    const windowSize = Math.max(1, Math.round(sampleRate * SETTINGS.WINDOW_SEC));
    const windowCount = Math.ceil(length / windowSize);
    const windowPower = new Float64Array(windowCount);
    const windowClipped = new Uint8Array(windowCount);
    const channelPower = [];
    let peak = 0, clippedSamples = 0, totalPower = 0, dcOffset = 0;

    for (const data of channels) {
      let sum = 0, sumSq = 0;
      for (let w = 0; w < windowCount; w++) {
        const start = w * windowSize, end = Math.min(length, start + windowSize);
        let wSum = 0, wSumSq = 0;
        for (let i = start; i < end; i++) {
          let v = data[i];
          if (!Number.isFinite(v)) v = v > 0 ? 1 : v < 0 ? -1 : 0; // 壊れた値で判定が狂うのを防ぐ
          const a = v < 0 ? -v : v;
          if (a > peak) peak = a;
          if (a >= SETTINGS.CLIP_LEVEL) { clippedSamples++; windowClipped[w] = 1; }
          wSum += v;
          wSumSq += v * v;
        }
        const n = end - start;
        // 区間平均を引き、DCオフセットを音やノイズと誤認しないようにする
        const power = Math.max(0, wSumSq / n - (wSum / n) * (wSum / n));
        if (power > windowPower[w]) windowPower[w] = power;
        sum += wSum;
        sumSq += wSumSq;
      }
      const mean = sum / length;
      if (Math.abs(mean) > Math.abs(dcOffset)) dcOffset = mean;
      channelPower.push(sumSq / length);
      totalPower += sumSq / length;
    }

    const windowDb = Array.from(windowPower, powerToDb);
    const samplesIn = (w) => Math.min(length, (w + 1) * windowSize) - w * windowSize;
    const isSilent = (w) => windowDb[w] < SETTINGS.SILENCE_DB;
    let first = 0, last = windowCount - 1, lead = 0, trail = 0, silent = 0;
    while (first < windowCount && isSilent(first)) lead += samplesIn(first++);
    while (last >= 0 && isSilent(last)) trail += samplesIn(last--);
    for (let w = 0; w < windowCount; w++) if (isSilent(w)) silent += samplesIn(w);

    const clipRegions = [];
    let clipRegionCount = 0, current = null;
    for (let w = 0; w < windowCount; w++) {
      if (!windowClipped[w]) { current = null; continue; }
      const end = Math.min(length, (w + 1) * windowSize) / sampleRate;
      if (current) { current.end = end; continue; }
      current = { start: (w * windowSize) / sampleRate, end };
      clipRegionCount++;
      if (clipRegions.length < SETTINGS.MAX_CLIP_REGIONS) clipRegions.push(current);
    }

    const noise = estimateNoiseFloor(windowDb);
    const metrics = {
      durationSec: length / sampleRate,
      peakDb: ampToDb(peak),
      rmsDb: powerToDb(totalPower / channels.length),
      clippedSamples,
      clippedRatio: clippedSamples / (length * channels.length),
      clipRegions,
      clipRegionCount,
      leadSilenceSec: lead / sampleRate,
      trailSilenceSec: trail / sampleRate,
      silenceRatio: silent / length,
      dcOffset,
      noiseFloorDb: noise.db,
      noiseFloorReliable: noise.reliable,
      hasDigitalSilence: noise.edited,
      stereo: null
    };

    if (channels.length === 2) {
      const [l, r] = channels;
      let cross = 0;
      for (let i = 0; i < length; i++) {
        const p = l[i] * r[i];
        if (Number.isFinite(p)) cross += p;
      }
      const denom = Math.sqrt(channelPower[0] * channelPower[1]) * length;
      const leftDb = powerToDb(channelPower[0]), rightDb = powerToDb(channelPower[1]);
      metrics.stereo = {
        leftRmsDb: leftDb,
        rightRmsDb: rightDb,
        // 正の値なら左が大きい。両方とも完全な無音なら測定不可(null)
        balanceDb: leftDb === -Infinity && rightDb === -Infinity ? null : leftDb - rightDb,
        phaseCorrelation: denom > 0 ? Math.max(-1, Math.min(1, cross / denom)) : null
      };
    }
    return metrics;
  }

  function estimateNoiseFloor(windowDb) {
    const levels = windowDb.filter((db) => db >= SETTINGS.DIGITAL_SILENCE_DB).sort((a, b) => a - b);
    const edited = levels.length < windowDb.length; // 編集で作られた無音がある
    if (!levels.length) return { db: -Infinity, reliable: false, edited };
    const at = (p) => levels[Math.min(levels.length - 1, Math.floor(levels.length * p))];
    const db = at(SETTINGS.NOISE_PERCENTILE);
    return { db, reliable: at(0.95) - db >= SETTINGS.NOISE_MIN_CONTRAST_DB, edited };
  }

  /* ===== 表示用の整形 ===== */

  const fmtDb = (db) => (db === -Infinity ? '−∞ dBFS' : signed(db, 2) + ' dBFS');
  const signed = (n, digits) => {
    const s = Math.abs(n).toFixed(digits);
    return (n < 0 && Number(s) !== 0 ? '-' : '') + s;
  };
  const fmtSec = (s) => s.toFixed(2) + ' 秒';
  function fmtRatio(r) {
    const pct = r * 100;
    if (pct > 0 && pct < 0.001) return '0.001%未満';
    return pct.toFixed(pct > 0 && pct < 1 ? 3 : 1) + '%';
  }
  function fmtTime(sec) {
    const t = Math.floor(sec * 10) / 10;
    const m = Math.floor(t / 60), s = (t - m * 60).toFixed(1);
    return m + ':' + (s.length < 4 ? '0' + s : s);
  }

  /* ===== 判定 ===== */

  /** 測定値を基準と照らし、項目ごとの判定・理由・直し方を返す */
  function judge(m, info) {
    const T = THRESHOLDS;
    const checks = [];
    const add = (id, label, term, value, status, reason, fix, scale) =>
      checks.push({ id, label, term, value, status, statusLabel: STATUS_LABELS[status], reason, fix: fix || '', scale: scale || null });
    const silentFile = m.peakDb === -Infinity;
    const noSound = '音が記録されていません。ミュート、書き出し範囲、マイクの選択を確認して、書き出し直すか録り直してください。';

    // ピーク
    {
      const v = m.peakDb;
      const scale = { min: -40, max: 0, okMin: T.PEAK_MIN_DB, okMax: T.PEAK_MAX_DB, value: v };
      const args = ['peak', 'ピークレベル', '録音の中で一番大きい瞬間の音量です。0 dBFSがデジタル録音の上限です。', fmtDb(v)];
      if (v > T.PEAK_MAX_DB) add(...args, 'bad', `上限の目安（${T.PEAK_MAX_DB} dBFS）を超えています。音割れしている可能性があります。`, '録音ゲインを下げて録り直してください。一番大きく歌う部分で -6 dBFS 前後に収まると安心です。', scale);
      else if (v < T.PEAK_MIN_DB) add(...args, 'warn', silentFile ? '音が検出できませんでした。' : `一番大きい部分でも ${T.PEAK_MIN_DB} dBFS に届かず、音量が小さめです。`, silentFile ? noSound : '録音ゲインを少し上げるか、マイクとの距離を近づけて録り直してください。', scale);
      else add(...args, 'ok', '音割れせず、十分な大きさで録れています。', '', scale);
    }

    // クリッピング
    {
      const n = m.clippedSamples;
      const args = ['clipping', 'クリッピング（音割れ）', '音が上限の0 dBFSに達し、波形の頭がつぶれた状態です。', `${n.toLocaleString('en-US')} サンプル（${fmtRatio(m.clippedRatio)}）`];
      if (n > T.CLIP_MAX_SAMPLES) add(...args, 'bad', `上限に達した箇所が ${m.clipRegionCount} か所あります。つぶれた波形は、MIXで完全には元に戻せません。`, '録音ゲインを下げて録り直してください。録音後に音量だけ下げても、音割れは直りません。書き出しで音量を上げていた場合は、上げずに書き出し直してください。');
      else add(...args, 'ok', '上限に達したサンプルはありません。');
    }

    // RMS
    {
      const v = m.rmsDb;
      const scale = { min: -60, max: 0, okMin: T.RMS_MIN_DB, okMax: T.RMS_MAX_DB, value: v };
      const args = ['rms', 'RMSレベル', '録音全体の平均的な音量です。無音部分も含めて計算します。', fmtDb(v)];
      if (v < T.RMS_MIN_DB) add(...args, 'warn', silentFile ? '音が検出できませんでした。' : `平均音量が ${T.RMS_MIN_DB} dBFS を下回り、音量不足です。`, silentFile ? noSound : '録音ゲインを上げるか、マイクに近づいて録り直してください。長い無音がある場合は、それが平均を下げていることもあります。', scale);
      else if (v > T.RMS_MAX_DB) add(...args, 'warn', `平均音量が ${T.RMS_MAX_DB} dBFS を超えています。音量が大きすぎる可能性があります。`, '録音ゲインを下げてください。コンプレッサーや音圧を上げる処理をかけている場合は、外して書き出してください。', scale);
      else add(...args, 'ok', '平均音量は目安の範囲内です。', '', scale);
    }

    // ノイズフロア
    {
      const v = m.noiseFloorDb;
      const scale = { min: -90, max: 0, okMin: -90, okMax: T.NOISE_FLOOR_MAX_DB, value: v };
      const args = ['noiseFloor', 'ノイズフロア（推定値）', '歌っていない間に残る、部屋や機材の雑音の大きさです。静かな区間のRMSから推定しています。'];
      if (v === -Infinity) add(...args, '測定できません', 'na', '編集で作られた無音しかなく、ノイズを推定できる区間がありません。');
      else if (v > T.NOISE_FLOOR_MAX_DB && !m.noiseFloorReliable && m.hasDigitalSilence) add(...args, '測定できません', 'na', '歌っていない部分が編集で完全な無音になっており、残りに静かな区間がないため、ノイズを推定できません。');
      else if (v > T.NOISE_FLOOR_MAX_DB) add(...args, fmtDb(v), 'warn',
        m.noiseFloorReliable
          ? `静かな区間でも ${T.NOISE_FLOOR_MAX_DB} dBFS を超える音が残っています。環境ノイズの可能性があります。`
          : `${T.NOISE_FLOOR_MAX_DB} dBFS を超えています。ただし、はっきり静かな区間が見つからないため、歌声の音量を拾っている可能性もあります。`,
        'エアコン、換気扇、PCのファンを止め、窓を閉めて録り直してください。歌の前に1秒ほど黙った部分を残すと、推定が正確になります。', scale);
      else add(...args, fmtDb(v), 'ok', '静かな区間の雑音は目安より小さく収まっています。', '', scale);
    }

    // 冒頭・末尾の無音
    for (const [id, label, v, where] of [
      ['leadSilence', '冒頭の無音', m.leadSilenceSec, '冒頭'],
      ['trailSilence', '末尾の無音', m.trailSilenceSec, '末尾']
    ]) {
      const args = [id, label, `ファイルの${where}で、音がほとんどない（${SETTINGS.SILENCE_DB} dBFS未満の）時間です。`, fmtSec(v)];
      if (v > T.EDGE_SILENCE_MAX_SEC) add(...args, 'warn', `${where}の無音が ${T.EDGE_SILENCE_MAX_SEC} 秒を超えています。切り取りをおすすめします。`,
        id === 'leadSilence'
          ? '余分な無音を切り取ってください。ただし、伴奏と頭をそろえて書き出している場合は、切るとタイミングがずれます。その場合はそのまま送り、MIX師に伝えてください。'
          : '歌い終わりの余韻を残して、余分な無音を切り取ってください。');
      else add(...args, 'ok', `${where}の無音は ${T.EDGE_SILENCE_MAX_SEC} 秒以内です。`);
    }

    // 無音割合
    {
      const v = m.silenceRatio, max = T.SILENCE_RATIO_MAX;
      const args = ['silenceRatio', '全体の無音割合', `ファイル全体のうち、音がほとんどない（${SETTINGS.SILENCE_DB} dBFS未満の）時間の割合です。`, fmtRatio(v)];
      if (v > max) add(...args, 'warn', `無音が全体の ${Math.round(max * 100)}% を超えています。`, '録音の抜けや、書き出し範囲の間違いがないか確認してください。間奏やハモリのパートで無音が多いだけなら問題ありません。');
      else add(...args, 'ok', `無音は全体の ${Math.round(max * 100)}% 以内です。`);
    }

    // サンプリングレート
    {
      const v = info.sampleRate, fromHeader = info.sampleRateSource !== 'decoded';
      const args = ['sampleRate', 'サンプリングレート', '1秒間に音を記録する回数です。大きいほど高い音まで記録できます。', `${v.toLocaleString('en-US')} Hz`];
      const note = fromHeader ? '' : ' ファイルから直接読み取れなかったため、ブラウザが変換した後の値です。録音ソフト側でも確認してください。';
      if (v < T.SAMPLE_RATE_MIN) add(...args, 'warn', `${T.SAMPLE_RATE_MIN} Hz を下回っています。高い音の成分が記録されていません。${note}`, '録音ソフトの設定を 44100 Hz か 48000 Hz にして録り直してください。あとから数値だけ変換しても、音質は戻りません。');
      else if (v > T.SAMPLE_RATE_STANDARD_MAX) add(...args, 'ok', `一般的な 44100 / 48000 Hz より高い設定です。品質に問題はありませんが、依頼先の指定を確認してください。${note}`);
      else add(...args, 'ok', `歌の受け渡しで一般的な設定です。${note}`);
    }

    // DCオフセット
    {
      const v = m.dcOffset;
      const args = ['dcOffset', 'DCオフセット', '波形の中心が0から上下にずれている量です。機材の不具合などで起こります。', signed(v, 4)];
      if (Math.abs(v) > T.DC_OFFSET_MAX) add(...args, 'warn', `ずれが ${T.DC_OFFSET_MAX} を超えています。編集点での「プツッ」という音や、音量の余裕の減少につながります。`, 'オーディオインターフェースやケーブルを確認してください。録音ソフトの「DCオフセット除去」でも直せます。');
      else add(...args, 'ok', '波形の中心はほぼ0です。');
    }

    // ステレオ
    {
      const balance = ['balance', '左右の音量差', 'ステレオの左と右の平均音量の差です。'];
      const phase = ['phase', '位相相関', '左右の波形がどれだけそろっているかを -1〜1 で表します。0未満だと、スマホなどのモノラル再生で音が痩せたり消えたりします。'];
      const s = m.stereo;
      if (!s) {
        const why = info.channels === 1 ? 'モノラルのため対象外です。歌の録音はモノラルで問題ありません。' : 'この項目は2チャンネル（ステレオ）だけが対象です。';
        add(...balance, '—', 'na', why);
        add(...phase, '—', 'na', why);
      } else {
        const d = s.balanceDb;
        if (d === null) add(...balance, '測定できません', 'na', '左右とも音がないため測定できません。');
        else {
          const side = d > 0 ? '左' : '右', abs = Math.abs(d);
          if (abs === Infinity) add(...balance, `${side}のみ`, 'warn', `${side}チャンネルにしか音が入っていません。`, 'モノラルで書き出し直すか、録音ソフトの入力チャンネルの設定を確認してください。');
          else {
            const value = abs < 0.005 ? '0.00 dB' : `${abs.toFixed(2)} dB（${side}が大きい）`;
            if (abs > T.BALANCE_MAX_DB) add(...balance, value, 'warn', `左右の差が ${T.BALANCE_MAX_DB} dB を超えています。`, '録音ソフトのパン（左右の位置）が中央か確認してください。マイク1本の録音なら、モノラルでの書き出しをおすすめします。');
            else add(...balance, value, 'ok', '左右の音量はほぼそろっています。');
          }
        }
        const c = s.phaseCorrelation;
        if (c === null) add(...phase, '測定できません', 'na', '片方または両方のチャンネルに音がないため測定できません。');
        else {
          const scale = { min: -1, max: 1, okMin: T.PHASE_CORRELATION_MIN, okMax: 1, value: c };
          if (c < T.PHASE_CORRELATION_MIN) add(...phase, signed(c, 2), 'bad', '左右の波形が打ち消し合っています。位相の問題があり、モノラル再生で声が消えるおそれがあります。', '片方のチャンネルの位相反転（Ø）が入っていないか確認してください。ステレオ化のエフェクトを外し、モノラルで書き出すと確実です。', scale);
          else add(...phase, signed(c, 2), 'ok', 'モノラルで再生しても、大きく打ち消し合う心配はありません。', '', scale);
        }
      }
    }
    return checks;
  }

  function overallOf(checks) {
    const count = (s) => checks.filter((c) => c.status === s).length;
    const counts = { ok: count('ok'), warn: count('warn'), bad: count('bad'), na: count('na') };
    const status = counts.bad ? 'bad' : counts.warn ? 'warn' : 'ok';
    return { status, label: OVERALL_LABELS[status], counts };
  }

  /**
   * 解析の入口。
   * @param {{channels: Float32Array[], sampleRate: number, fileName?: string, fileSize?: number|null,
   *          sourceSampleRate?: number|null, sourceIsGenerated?: boolean, format?: string|null}} input
   *   sampleRate は波形データのレート、sourceSampleRate は元ファイルに書かれたレート
   */
  function analyze(input) {
    const metrics = measure(input.channels, input.sampleRate);
    const known = input.sourceSampleRate > 0;
    const info = {
      name: input.fileName || '',
      sizeBytes: input.fileSize == null ? null : input.fileSize,
      format: input.format || null,
      durationSec: metrics.durationSec,
      sampleRate: known ? input.sourceSampleRate : input.sampleRate,
      sampleRateSource: input.sourceIsGenerated ? 'generated' : known ? 'header' : 'decoded',
      channels: input.channels.length
    };
    const checks = judge(metrics, info);
    return { info, metrics, checks, overall: overallOf(checks) };
  }

  /** 波形描画用に、区間ごとの最小値・最大値・クリップ有無をまとめる */
  function buildWaveform(channels, buckets) {
    const length = channels[0].length;
    const n = Math.max(1, Math.min(buckets, length));
    const min = new Float32Array(n), max = new Float32Array(n), clipped = new Uint8Array(n);
    for (let b = 0; b < n; b++) {
      const start = Math.floor((b * length) / n), end = Math.floor(((b + 1) * length) / n);
      let lo = Infinity, hi = -Infinity;
      for (const data of channels) {
        for (let i = start; i < end; i++) {
          const v = data[i];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      min[b] = lo === Infinity ? 0 : lo;
      max[b] = hi === -Infinity ? 0 : hi;
      if (hi >= SETTINGS.CLIP_LEVEL || lo <= -SETTINGS.CLIP_LEVEL) clipped[b] = 1;
    }
    return { min, max, clipped };
  }

  /* ===== 結果の書き出し ===== */

  function fmtSize(bytes) {
    if (bytes == null) return 'なし（合成音声）';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1048576).toFixed(2) + ' MB';
  }
  function fmtChannels(n) {
    return n === 1 ? '1（モノラル）' : n === 2 ? '2（ステレオ）' : String(n);
  }

  function toText(result) {
    const { info, checks, overall } = result;
    const lines = [
      '【VOCALINK VOCAL CHECK 結果】',
      `総合判定：${overall.label}`,
      '',
      `ファイル名：${info.name}`,
      `サイズ：${fmtSize(info.sizeBytes)}`,
      `長さ：${fmtSec(info.durationSec)}`,
      `サンプリングレート：${info.sampleRate} Hz`,
      `チャンネル数：${fmtChannels(info.channels)}`,
      ''
    ];
    for (const c of checks) {
      lines.push(`[${c.statusLabel}] ${c.label}：${c.value}`);
      if (c.status === 'warn' || c.status === 'bad') lines.push(`  理由：${c.reason}`, `  直し方：${c.fix}`);
    }
    if (result.metrics.clipRegions.length) lines.push('', `音割れの位置：${clipTimes(result.metrics, 10)}`);
    lines.push('', `※${DISCLAIMER}`);
    return lines.join('\n');
  }

  function clipTimes(metrics, limit) {
    const shown = metrics.clipRegions.slice(0, limit).map((r) => fmtTime(r.start)).join('、');
    const rest = metrics.clipRegionCount - Math.min(limit, metrics.clipRegions.length);
    return rest > 0 ? `${shown} ほか${rest}か所` : shown;
  }

  /** JSONに出力できる形へ変換する。-Infinity（完全な無音）は null になる */
  function toReport(result, now) {
    return {
      tool: 'VOCALINK VOCAL CHECK（デモ版）',
      generatedAt: (now || new Date()).toISOString(),
      overall: result.overall,
      file: result.info,
      metrics: result.metrics,
      checks: result.checks.map(({ scale, term, ...rest }) => rest),
      thresholds: THRESHOLDS,
      disclaimer: DISCLAIMER
    };
  }

  /* ===== ファイルヘッダーの読み取り =====
   * decodeAudioData は再生環境のレートに変換した結果しか返さないため、
   * 元のサンプリングレートはファイルから直接読む。読めない場合は null。 */

  function readHeader(arrayBuffer) {
    const b = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    const tag = (o, s) => {
      if (o < 0 || o + s.length > b.length) return false;
      for (let i = 0; i < s.length; i++) if (b[o + i] !== s.charCodeAt(i)) return false;
      return true;
    };
    const none = (format) => ({ format, sampleRate: null });
    try {
      if ((tag(0, 'RIFF') || tag(0, 'RF64')) && tag(8, 'WAVE')) {
        for (let o = 12; o + 8 <= b.length;) {
          const size = view.getUint32(o + 4, true);
          if (tag(o, 'fmt ')) return { format: 'WAV', sampleRate: view.getUint32(o + 12, true) || null };
          o += 8 + size + (size % 2);
        }
        return none('WAV');
      }
      if (tag(0, 'OggS')) {
        const limit = Math.min(b.length, 4096);
        for (let o = 0; o < limit; o++) {
          if (b[o] === 1 && tag(o + 1, 'vorbis')) return { format: 'OGG', sampleRate: view.getUint32(o + 12, true) || null };
          if (tag(o, 'OpusHead')) return { format: 'OGG', sampleRate: 48000 }; // Opusは常に48kHzで動作する
          if (tag(o, 'fLaC')) return { format: 'OGG', sampleRate: flacRate(b, o) };
        }
        return none('OGG');
      }
      if (tag(4, 'ftyp')) return { format: 'M4A', sampleRate: mp4Rate(b, view, tag) };

      let start = 0;
      if (tag(0, 'ID3')) start = 10 + ((b[6] & 127) << 21 | (b[7] & 127) << 14 | (b[8] & 127) << 7 | (b[9] & 127)) + (b[5] & 16 ? 10 : 0);
      if (tag(start, 'fLaC')) return { format: 'FLAC', sampleRate: flacRate(b, start) };
      const limit = Math.min(b.length - 4, start + 65536);
      for (let o = start; o < limit; o++) {
        const f = mp3Frame(b, o);
        if (!f) continue;
        const next = mp3Frame(b, o + f.size); // 偶然の一致を避けるため、次のフレームも確認する
        if (next && next.sampleRate === f.sampleRate) return { format: 'MP3', sampleRate: f.sampleRate };
      }
    } catch (e) {
      if (!(e instanceof RangeError)) throw e; // 途中で切れたファイル
    }
    return none(null);
  }

  function flacRate(b, o) {
    const p = o + 18; // 'fLaC'(4) + ブロックヘッダー(4) + STREAMINFO先頭からの位置(10)
    if (p + 3 > b.length) return null;
    return (b[p] << 12 | b[p + 1] << 4 | b[p + 2] >> 4) || null;
  }

  function mp3Frame(b, o) {
    if (o + 4 > b.length || b[o] !== 255 || (b[o + 1] & 224) !== 224) return null;
    const version = (b[o + 1] >> 3) & 3, layer = (b[o + 1] >> 1) & 3; // version 3=MPEG1 2=MPEG2 0=MPEG2.5
    const bitrateIndex = b[o + 2] >> 4, rateIndex = (b[o + 2] >> 2) & 3, padding = (b[o + 2] >> 1) & 1;
    if (version === 1 || layer !== 1 || !bitrateIndex || bitrateIndex === 15 || rateIndex === 3) return null;
    const sampleRate = [44100, 48000, 32000][rateIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const kbps = (version === 3
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[bitrateIndex];
    return { sampleRate, size: Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / sampleRate) + padding };
  }

  function mp4Rate(b, view, tag) {
    const containers = ['moov', 'trak', 'mdia', 'minf', 'stbl'];
    const walk = (o, end) => {
      while (o + 8 <= end) {
        let size = view.getUint32(o), header = 8;
        if (size === 1) { size = view.getUint32(o + 8) * 4294967296 + view.getUint32(o + 12); header = 16; }
        else if (size === 0) size = end - o;
        if (size < header) return null;
        if (tag(o + 4, 'stsd')) {
          const e = o + header + 8;
          if (['mp4a', 'alac', 'fLaC', 'Opus'].some((t) => tag(e + 4, t))) return view.getUint16(e + 32) || null;
        } else if (containers.some((t) => tag(o + 4, t))) {
          const found = walk(o + header, Math.min(end, o + size));
          if (found) return found;
        }
        o += size;
      }
      return null;
    };
    return walk(0, b.length);
  }

  /* ===== お試し用の合成音声 ===== */

  const SAMPLES = Object.freeze({
    normal: 'サンプル1：正常な録音',
    clipped: 'サンプル2：音割れしている録音',
    noisy: 'サンプル3：ノイズと無音が多い録音'
  });

  function generateSample(kind) {
    if (!Object.prototype.hasOwnProperty.call(SAMPLES, kind)) throw new Error('不明なサンプルです: ' + kind);
    const sampleRate = 44100;
    const config = {
      normal: { duration: 8, start: 0.6, end: 7.4, gain: 0.45, noise: 0.0008 },
      clipped: { duration: 8, start: 0.6, end: 7.4, gain: 1.5, noise: 0.0008 },
      noisy: { duration: 12, start: 3.5, end: 8.5, gain: 0.4, noise: 0.016 }
    }[kind];
    const n = config.duration * sampleRate;
    const voice = new Float32Array(n);
    const melody = [262, 294, 330, 392, 330, 294, 330, 262]; // ドレミソミレミド
    const noteSec = (config.end - config.start) / melody.length;

    // 倍音とビブラートで歌声に近い波形を作る
    melody.forEach((freq, k) => {
      const begin = Math.round((config.start + k * noteSec) * sampleRate);
      const len = Math.round(noteSec * 0.8 * sampleRate); // 残り20%は息継ぎ
      let phase = 0;
      for (let i = 0; i < len; i++) {
        const t = i / sampleRate, remain = (len - i) / sampleRate;
        phase += (2 * Math.PI * freq * (1 + 0.008 * Math.sin(2 * Math.PI * 5.5 * t))) / sampleRate;
        const envelope = Math.min(1, t / 0.05, remain / 0.08);
        voice[begin + i] = envelope * (0.6 * Math.sin(phase) + 0.25 * Math.sin(2 * phase) + 0.12 * Math.sin(3 * phase) + 0.06 * Math.sin(4 * phase));
      }
    });

    let seed = 20261224; // 毎回同じ結果になるよう、乱数の種を固定する
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2147483648 - 1;
    };
    const render = (gain) => {
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sampleRate;
        // noisy は前後を編集で消した無音にし、間の区間にノイズを残す
        if (kind === 'noisy' && (t < 3 || t >= 9)) continue;
        const v = voice[i] * gain + random() * config.noise;
        out[i] = Math.max(-1, Math.min(1, v));
      }
      return out;
    };
    const channels = kind === 'clipped' ? [render(config.gain), render(config.gain * 0.92)] : [render(config.gain)];
    return { channels, sampleRate, name: SAMPLES[kind] };
  }

  return {
    THRESHOLDS, SETTINGS, STATUS_LABELS, OVERALL_LABELS, DISCLAIMER, SAMPLES,
    measure, judge, overallOf, analyze, buildWaveform, readHeader, generateSample,
    toText, toReport, clipTimes, fmtSec, fmtSize, fmtChannels, fmtTime
  };
});
