/* VOCALINK VOCAL CHECK - 画面の制御。音声はこのページの外へ送らない。 */
(function () {
  'use strict';

  const A = window.VocalAnalysis;
  const MAX_FILE_BYTES = 300 * 1024 * 1024; // これ以上はブラウザのメモリ不足で落ちるおそれがある
  const EXTENSIONS = /\.(wav|mp3|m4a|ogg|flac)$/i;
  const ICONS = { ok: '✓', warn: '!', bad: '✕', na: '–' };
  const SUMMARIES = {
    ok: 'このまま送って大丈夫そうです。',
    warn: '送る前に、下の「注意」の項目を確認してください。',
    bad: 'このまま送らず、下の「要確認」の項目を先に直してください。'
  };

  const $ = (id) => document.getElementById(id);
  const drop = $('drop'), fileInput = $('file');
  let current = null; // 表示中の結果
  let waveform = null;
  let job = 0;        // 解析中に別のファイルが選ばれたら、古い結果を捨てるための番号

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  /* ----- 入力 ----- */

  $('pick').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const files = [...fileInput.files];
    fileInput.value = ''; // 同じファイルを続けて選べるようにする
    handleFiles(files);
  });

  // 枠の外に落としても、ブラウザがファイルを開いてページが切り替わらないようにする
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    drop.classList.add('is-over');
  });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) drop.classList.remove('is-over'); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    drop.classList.remove('is-over');
    handleFiles([...e.dataTransfer.files]);
  });

  document.querySelectorAll('[data-sample]').forEach((button) => {
    button.addEventListener('click', () => {
      const kind = button.dataset.sample;
      run('サンプルを解析しています…', async () => {
        const sample = A.generateSample(kind);
        return { channels: sample.channels, sampleRate: sample.sampleRate, sourceSampleRate: sample.sampleRate, sourceIsGenerated: true, fileName: sample.name, format: '合成音声' };
      });
    });
  });

  function handleFiles(files) {
    if (!files.length) return;
    const extra = files.length > 1 ? '1つずつ解析します。最初のファイルだけを使います。' : '';
    run(`${extra}「${files[0].name}」を解析しています…`, () => loadFile(files[0]));
  }

  /* ----- 読み込みと解析 ----- */

  /** 画面にそのまま出せるエラー */
  class UserError extends Error {}

  async function loadFile(file) {
    if (!file.size) throw new UserError('ファイルの中身が空です。書き出しが途中で止まっていないか確認してください。');
    if (file.size > MAX_FILE_BYTES) throw new UserError(`ファイルが大きすぎます（${A.fmtSize(file.size)}）。300MB以下のファイルで試してください。`);

    let buffer;
    try {
      buffer = await file.arrayBuffer();
    } catch (e) {
      throw new UserError('ファイルを読み込めませんでした。ファイルが移動・削除されていないか確認して、もう一度選んでください。フォルダは選べません。');
    }
    const header = A.readHeader(buffer);
    if (!header.format && !EXTENSIONS.test(file.name)) {
      throw new UserError('対応していない形式です。WAV / MP3 / M4A / OGG / FLAC の音声ファイルを選んでください。');
    }

    const decoded = await decode(buffer, header.sampleRate, header.format);
    const channels = [];
    for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c));
    return { channels, sampleRate: decoded.sampleRate, sourceSampleRate: header.sampleRate, fileName: file.name, fileSize: file.size, format: header.format };
  }

  async function decode(buffer, sampleRate, format) {
    const Context = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Context) throw new UserError('このブラウザは音声の解析に対応していません。最新のChrome、Edge、Safari、Firefoxで開いてください。');
    let context;
    try {
      context = new Context(1, 1, sampleRate || 48000); // 元と同じレートにして、変換による波形の変化を避ける
    } catch (e) {
      context = new Context(1, 1, 48000);
    }
    let decoded;
    try {
      decoded = await context.decodeAudioData(buffer);
    } catch (e) {
      throw new UserError(`このブラウザでは${format ? `、この${format}` : 'この'}ファイルを再生用に変換（デコード）できませんでした。\nファイルが壊れているか、ブラウザが対応していない形式です。\nWAV（16bitか24bit）で書き出し直すか、別のブラウザで試してください。`);
    }
    if (!decoded.length) throw new UserError('ファイルに音声が入っていません。書き出し範囲を確認してください。');
    return decoded;
  }

  async function run(message, load) {
    const id = ++job;
    const buttons = document.querySelectorAll('[data-sample], #pick');
    $('error').hidden = true;
    $('result').hidden = true;
    current = null;
    $('status').textContent = message;
    buttons.forEach((b) => { b.disabled = true; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30)); // 「解析中」の表示を先に描画させる
      const input = await load();
      if (id !== job) return;
      const result = A.analyze(input);
      waveform = A.buildWaveform(input.channels, 2000);
      current = result;
      render(result);
      $('status').textContent = `解析が終わりました。総合判定は「${result.overall.label}」です。`;
    } catch (e) {
      if (id !== job) return;
      $('status').textContent = '';
      if (!(e instanceof UserError)) console.error(e);
      $('error').textContent = e instanceof UserError ? e.message : '解析中に問題が起きました。ファイルが長すぎてメモリが足りない可能性があります。短く切ったファイルか、パソコンのブラウザで試してください。';
      $('error').hidden = false;
    } finally {
      if (id === job) buttons.forEach((b) => { b.disabled = false; });
    }
  }

  /* ----- 結果の表示 ----- */

  function render(result) {
    const { info, metrics, overall } = result;
    $('verdict').className = `verdict is-${overall.status}`;
    $('verdict-text').textContent = overall.label;
    $('verdict-summary').textContent = SUMMARIES[overall.status];
    const c = overall.counts;
    $('verdict-counts').textContent = `要確認 ${c.bad}件、注意 ${c.warn}件、OK ${c.ok}件` + (c.na ? `、対象外 ${c.na}件` : '');

    const order = { bad: 0, warn: 1, ok: 2, na: 3 }; // 直すべき項目を上に出す
    const sorted = result.checks.slice().sort((a, b) => order[a.status] - order[b.status]);
    $('checks').replaceChildren(...sorted.map(renderCheck));

    const rows = [
      ['ファイル名', info.name],
      ['形式', info.format || '不明'],
      ['サイズ', A.fmtSize(info.sizeBytes)],
      ['長さ', A.fmtSec(info.durationSec)],
      ['サンプリングレート', `${info.sampleRate.toLocaleString('en-US')} Hz${info.sampleRateSource === 'decoded' ? '（ブラウザ変換後の値）' : ''}`],
      ['チャンネル数', A.fmtChannels(info.channels)]
    ];
    $('info').replaceChildren(...rows.map(([key, value]) => {
      const row = el('div');
      row.append(el('dt', '', key), el('dd', '', value));
      return row;
    }));

    const clipped = metrics.clipRegionCount > 0;
    $('wave-end').textContent = A.fmtTime(info.durationSec);
    $('wave-note').textContent = clipped
      ? `赤いマーカーが音割れの位置です：${A.clipTimes(metrics, 10)}`
      : '音割れした位置はありません。';
    $('wave').setAttribute('aria-label', `録音全体の波形。長さ${A.fmtSec(info.durationSec)}。${clipped ? `音割れは${metrics.clipRegionCount}か所。` : '音割れなし。'}`);

    $('export-status').textContent = '';
    $('copy-manual').hidden = true;
    $('result').hidden = false;
    drawWave();
    $('verdict-title').focus({ preventScroll: true });
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    $('verdict').scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  }

  function renderCheck(check) {
    const item = el('li', `check is-${check.status}`);
    const head = el('div', 'check-head');
    const badge = el('span', 'badge');
    const icon = el('span', '', ICONS[check.status]);
    icon.setAttribute('aria-hidden', 'true');
    badge.append(icon, check.statusLabel);
    head.append(badge, el('h3', '', check.label), el('p', 'value', check.value));
    if (check.scale) head.append(renderScale(check.scale));

    const body = el('div', 'check-body');
    body.append(el('p', '', check.reason));
    if (check.fix) {
      const fix = el('p', 'fix');
      fix.append(el('b', '', '直し方'), check.fix);
      body.append(fix);
    }
    body.append(el('p', 'term', `${check.label}とは：${check.term}`));
    item.append(head, body);
    return item;
  }

  /** 目安の範囲（帯）と現在値（縦線）。同じ内容は文字でも示しているので読み上げからは外す */
  function renderScale(scale) {
    const pct = (v) => Math.max(0, Math.min(100, ((v - scale.min) / (scale.max - scale.min)) * 100));
    const bar = el('div', 'scale'), range = el('span', 'scale-ok'), now = el('span', 'scale-now');
    bar.setAttribute('aria-hidden', 'true');
    range.style.left = `${pct(scale.okMin)}%`;
    range.style.width = `${pct(scale.okMax) - pct(scale.okMin)}%`;
    now.style.left = `${pct(scale.value)}%`;
    bar.append(range, now);
    return bar;
  }

  function drawWave() {
    if (!waveform || $('result').hidden) return;
    const canvas = $('wave');
    const width = canvas.clientWidth, height = canvas.clientHeight, ratio = window.devicePixelRatio || 1;
    if (!width) return;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const g = canvas.getContext('2d');
    g.scale(ratio, ratio);
    const marker = 12, middle = marker + (height - marker) / 2, half = (height - marker) / 2 - 4;
    const { min, max, clipped } = waveform, n = min.length;
    const y = (v) => middle - Math.max(-1, Math.min(1, v)) * half;

    g.fillStyle = '#d5d9e4';
    for (const v of [1, 0, -1]) g.fillRect(0, y(v), width, 1); // 上限・中心・下限
    const marks = [];
    g.fillStyle = '#2457d6';
    for (let x = 0; x < width; x++) {
      const from = Math.floor((x * n) / width), to = Math.max(from + 1, Math.floor(((x + 1) * n) / width));
      let lo = Infinity, hi = -Infinity, clip = false;
      for (let i = from; i < to && i < n; i++) {
        lo = Math.min(lo, min[i]); hi = Math.max(hi, max[i]);
        if (clipped[i]) clip = true;
      }
      if (clip) marks.push(x);
      g.fillRect(x, y(hi), 1, Math.max(1, y(lo) - y(hi)));
    }
    g.fillStyle = '#d93a3a';
    let lastTriangle = -Infinity;
    for (const x of marks) {
      g.fillRect(x, y(1), 1, 6);
      g.fillRect(x, y(-1) - 5, 1, 6);
      if (x - lastTriangle < 10) continue; // 三角が重なって帯にならないよう間引く
      g.beginPath();
      g.moveTo(x - 5, 1); g.lineTo(x + 5, 1); g.lineTo(x, 11);
      g.fill();
      lastTriangle = x;
    }
  }
  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawWave, 100); });

  /* ----- コピーとダウンロード ----- */

  $('copy').addEventListener('click', async () => {
    if (!current) return;
    const text = A.toText(current);
    $('copy-manual').hidden = true;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (e) {
      copied = legacyCopy(text);
    }
    $('export-status').textContent = copied ? '結果をコピーしました。' : '';
    if (!copied) {
      $('copy-text').value = text;
      $('copy-manual').hidden = false;
      $('copy-text').focus();
      $('copy-text').select();
    }
  });

  function legacyCopy(text) {
    const area = el('textarea');
    area.value = text;
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* 手動コピーの案内に切り替える */ }
    area.remove();
    $('copy').focus();
    return ok;
  }

  $('download').addEventListener('click', () => {
    if (!current) return;
    const json = JSON.stringify(A.toReport(current), null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const link = el('a');
    link.href = url;
    const base = current.info.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80) || 'result';
    link.download = `vocal-check_${base}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    $('export-status').textContent = `「${link.download}」をダウンロードしました。`;
  });
})();
