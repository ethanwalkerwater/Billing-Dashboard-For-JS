import { invoke } from '@tauri-apps/api/core';
import { call, isTauri, type Lesson } from './bridge';
import { esc } from './format';
import { RATE, decodeTrack, duration, parseStamp, samples, stamp, suggestions, validCuts, wav, type Cut, type Track } from './review-audio';

export function closeReview() { document.querySelector<HTMLDialogElement>('dialog.split-review')?.close(); }

export function openReview(lesson: Lesson, lessons: Lesson[]) {
  closeReview();
  const dialog = document.createElement('dialog');
  dialog.className = 'split-review';
  dialog.setAttribute('aria-labelledby', 'split-title');
  dialog.innerHTML = `<header><div><small>课后录音</small><h2 id="split-title">手动分课</h2></div><button class="ghost" id="dismiss">关闭</button></header>
    <p class="source-title">${esc(lesson.title)} · ${esc(lesson.date)}</p>
    <details id="select-sources"><summary>选择课程原录音</summary><div id="course-list"></div></details><div class="split-load"><button class="ghost" id="reload">读取课程原录音</button><label class="ghost">选择本机原录音<input type="file" multiple accept="audio/*,.mp3,.wav,.m4a" aria-label="选择本机原录音"></label></div>
    <p id="message" role="status"></p><section id="work" hidden>
    <p id="sources"></p><h3>回听录音</h3><canvas height="52" width="960" aria-hidden="true"></canvas>
    <input id="seek" type="range" step="0.25" min="0" value="0" aria-label="录音播放位置">
    <div class="split-row"><button id="play" class="ghost">播放</button><output id="clock"></output><span id="nearby"></span></div>
    <div class="split-grid"><section><h3>建议核对的位置</h3><div id="hints"></div></section><section>
    <h3>设置两节课之间的分界</h3><p>时间从原录音开头算起。直接换课可填同一时刻，有课间可分别设定两端。</p>
    <div id="cuts"></div><div class="split-row"><button id="add" class="ghost">增加一处分界</button><button id="save" class="primary">保存本机草稿</button></div></section></div>
    <div id="result"></div></section>`;
  document.body.append(dialog);
  dialog.showModal();
  const el = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#' + id)!;
  const msg = (s: string) => { el('message').textContent = s; };
  const file = dialog.querySelector<HTMLInputElement>('[type=file]')!;
  const seek = el<HTMLInputElement>('seek');
  const sourceIds = lesson.kind === 'merged' ? [...new Set(lesson.sources ?? [])] : [lesson.id];
  const options = new Set([...sourceIds, ...lessons.filter(l => l.date === lesson.date && l.kind !== 'meeting' && l.kind !== 'merged' && ['done','failed','processing'].includes(l.status)).map(l => l.id)]);
  const courseList = el('course-list');
  for (const id of [...options].sort((a,b) => (lessons.find(l=>l.id===a)?.startAt ?? 0) - (lessons.find(l=>l.id===b)?.startAt ?? 0))) {
    const original = lessons.find(l => l.id === id);
    const label = document.createElement('label'), check = document.createElement('input');
    check.type = 'checkbox'; check.value = id; check.checked = sourceIds.includes(id);
    label.append(check, original ? original.start + ' · ' + original.title : '原课程 ' + (sourceIds.indexOf(id)+1)); courseList.append(label);
  }
  let tracks: Track[] = [], total = 0, cutCount = 0, draftKey = '', loadId = 0;
  let playbackId = 0;
  let hints: ReturnType<typeof suggestions> = [];
  let activeOwner = '';
  let context: AudioContext | undefined, node: AudioBufferSourceNode | undefined, anim = 0, playing = false;
  function stop() {
    playbackId++; playing = false;
    if (node) { node.onended = null; try { node.stop(); } catch {} node.disconnect(); node = undefined; }
    cancelAnimationFrame(anim);
    el('play').textContent = '播放';
  }
  function position(at: number) {
    seek.value = String(at);
    el('clock').textContent = stamp(at) + ' / ' + stamp(total);
    const nearby = hints.find(h => Math.abs(at-h.at) <= 3);
    el('nearby').textContent = nearby ? '附近可核对　' + stamp(nearby.at) : '';
  }
  async function play(from: number, until = total) {
    stop();
    if (until <= from) return;
    const playback = playbackId;
    context ??= new AudioContext();
    await context.resume();
    if (!dialog.open || playback !== playbackId) return;
    playing = true;
    el('play').textContent = '暂停回听';
    function chunk(at: number) {
      if (!playing || !context) return;
      const next = Math.min(at + 15, until), pcm = samples(tracks, at, next);
      if (!pcm.length) { stop(); return; }
      const buffer = context.createBuffer(1, pcm.length, RATE);
      const channel = buffer.getChannelData(0);
      for (let i=0; i<pcm.length; i++) channel[i] = pcm[i] / 32768;
      node = context.createBufferSource(); node.buffer = buffer; node.connect(context.destination);
      const began = context.currentTime;
      const update = () => { position(Math.min(next, at + context!.currentTime - began)); anim = requestAnimationFrame(update); };
      node.onended = () => { cancelAnimationFrame(anim); node?.disconnect(); node = undefined; position(next); if (next < until) chunk(next); else stop(); };
      node.start(); update();
    }
    chunk(from);
  }
  const safelyPlay = (from: number, until = total) => void play(from, until).catch(e => { stop(); msg('无法播放：' + String(e)); });
  function button(parent: HTMLElement, title: string, fn: () => void) {
    const b = document.createElement('button'); b.className = 'ghost sm'; b.textContent = title; b.onclick = fn; parent.append(b); return b;
  }
  function addCut(cut?: Cut) {
    const row = document.createElement('fieldset');
    row.innerHTML = '<legend></legend>';
    row.querySelector('legend')!.textContent = '分界 ' + (++cutCount);
    for (const [key, title] of [['end','上一节结束'],['start','下一节开始']] as const) {
      const label = document.createElement('label');
      label.textContent = title;
      const field = document.createElement('input'); field.placeholder = '00:00:00'; field.dataset.edge = key;
      field.value = cut ? stamp(cut[key]) : '';
      label.append(field); row.append(label);
      button(row, '取播放位置', () => { field.value = stamp(Number(seek.value)); invalidate(); }).setAttribute('aria-label',title + '取播放位置');
    }
    button(row, '移除', () => { row.remove(); invalidate(); });
    el('cuts').append(row);
  }
  function invalidate() {
    el('result').replaceChildren();
    msg('分界待保存。');
  }
  function ranges(cuts: Cut[]) {
    return [0,...cuts.map(c => c.start)].map((a,i) => [a, cuts[i]?.end ?? total]);
  }
  function showSaved(cuts: Cut[]) {
    const result = el('result');
    result.innerHTML = '<h3>已保存的分课草稿</h3>';
    ranges(cuts).forEach(([from,to],i) => {
      const row = document.createElement('div'); row.className = 'split-row';
      row.append('第 ' + (i+1) + ' 节　' + stamp(from) + ' – ' + stamp(to));
      button(row, '回听', () => safelyPlay(from,to));
      const exportBtn = button(row, '导出 WAV', async () => {
        exportBtn.disabled = true;
        try {
          const bytes = wav(samples(tracks, from, to));
          if (isTauri) {
            const saved = await invoke<boolean>('export_slice',bytes,{headers:{'x-review-owner':activeOwner,'x-review-part':String(i+1)}});
            if (saved && dialog.open) msg('已导出第 ' + (i+1) + ' 节的 WAV 文件。');
          } else {
            const url = URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}));
            const a = document.createElement('a'); a.href = url; a.download = '第' + (i+1) + '节.wav'; a.click();
            setTimeout(() => URL.revokeObjectURL(url),30000);
          }
        } catch(e) { msg('导出失败：' + String(e)); }
        finally { exportBtn.disabled = false; }
      });
      result.append(row);
      if (cuts[i] && cuts[i].start > to) {
        const p = document.createElement('p'); p.textContent = stamp(to) + ' – ' + stamp(cuts[i].start) + ' 课间，两节均已排除'; result.append(p);
      }
    });
  }
  async function load(files?: File[], ids = sourceIds) {
    const generation = ++loadId;
    stop(); hints = []; el('work').hidden = true; tracks = []; total = 0; cutCount = 0; draftKey = '';
    msg('正在读取原录音…');
    try {
      const who = isTauri ? await call<string>('review_identity') : 'browser-local';
      const items = files ?? ids;
      if (!items.length) throw new Error('请至少勾选一节课程或选择本机音频。');
      const decoded: Track[] = [];
      for (const item of items) {
        if (!dialog.open || generation !== loadId) return;
        const name = typeof item === 'string' ? lessons.find(l => l.id === item)?.title ?? '原课程 ' + (decoded.length+1) : item.name;
        msg('正在读取 ' + (decoded.length+1) + '/' + items.length + ' · ' + name);
        if (typeof item === 'string' && !isTauri) throw new Error('浏览器端请先选择本机音频。');
        const bytes = typeof item === 'string' ? await call<ArrayBuffer>('review_audio',{lessonId:item}) : await item.arrayBuffer();
        decoded.push(await decodeTrack(name, bytes));
      }
      if (!dialog.open || generation !== loadId) return;
      activeOwner = who; tracks = decoded; total = tracks.reduce((n,t) => n + duration(t), 0);
      draftKey = ['classroom-split-v1',who,...tracks.map(t=>t.hash)].join('/');
      seek.max = String(total); position(0);
      el('sources').replaceChildren();
      for (let i=0;i<tracks.length;i++) {
        const row = document.createElement('span'); row.textContent = (i+1)+'. '+tracks[i].name+'　'; el('sources').append(row);
        if (files && i>0) button(row, '上移', () => {
          const reordered = [...files]; [reordered[i-1],reordered[i]]=[reordered[i],reordered[i-1]]; void load(reordered);
        });
      }
      el('cuts').replaceChildren(); el('result').replaceChildren(); el('hints').replaceChildren();
      hints = suggestions(tracks);
      if (!hints.length) el('hints').textContent = '未发现明显停顿，可拖动播放位置自行核对。';
      for (const h of hints) {
        const item = document.createElement('div'); item.className = 'split-hint';
        const when = document.createElement('b'); when.textContent = stamp(h.at);
        const why = document.createElement('span'); why.textContent = h.why;
        item.append(when,why); el('hints').append(item);
        button(item, '试听前后', () => {
          safelyPlay(Math.max(0,h.at-5),Math.min(total,h.at+5));
          msg('正在核对 ' + stamp(h.at) + ' 附近的声音。');
        }).setAttribute('aria-label','试听 '+stamp(h.at)+' 前后');
        button(item, '在此换课', () => {
          stop(); position(h.at);
          const blank = Array.from(el('cuts').querySelectorAll('fieldset')).find(row => [...row.querySelectorAll('input')].every(i=>!i.value));
          if (blank) blank.querySelectorAll('input').forEach(input=>input.value=stamp(h.at));
          else addCut({end:h.at,start:h.at});
          invalidate();
        });

      }
      const canvas = dialog.querySelector('canvas')!, ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0,0,canvas.width,canvas.height);
        let elapsed=0; ctx.fillStyle='#456daf';
        for (const t of tracks) {
          for (let i=0;i<t.peaks.length;i++) {
            const x=Math.floor((elapsed+i/4)/total*canvas.width), h=Math.min(48,Math.max(1,Math.sqrt(t.peaks[i])*76));
            ctx.fillRect(x,(52-h)/2,1,h);
          }
          elapsed+=duration(t);
        }
        ctx.fillStyle='#9d6518';
        for (const h of hints) ctx.fillRect(Math.round(h.at/total*canvas.width),0,2,52);
      }
      el('work').hidden = false;
      let cuts: Cut[] = [];
      try { const saved = JSON.parse(localStorage.getItem(draftKey) ?? 'null'); if (Array.isArray(saved) && validCuts(saved,total)) cuts = saved; } catch {}
      if (cuts.length) { cuts.forEach(addCut); showSaved(cuts); msg('已恢复这份原录音的本机草稿。'); }
      else { addCut(); msg('先听建议位置前后的声音，再决定分界。'); }
    } catch(e) { if (dialog.open && generation === loadId) msg('无法读取完整原录音。' + String(e) + ' 可按授课顺序选择本机文件。'); }
  }
  el('save').onclick = () => {
    const cuts = Array.from(el('cuts').querySelectorAll('fieldset'), row => ({
      end:parseStamp(row.querySelector<HTMLInputElement>('[data-edge=end]')!.value),
      start:parseStamp(row.querySelector<HTMLInputElement>('[data-edge=start]')!.value)
    }));
    if (!validCuts(cuts,total)) { msg('请按 00:00:00 填写录音范围内的分界，每节应有录音，两节不能重叠。'); return; }
    try { localStorage.setItem(draftKey, JSON.stringify(cuts)); showSaved(cuts); msg('草稿已保存在这台电脑，可分别回听或导出。'); }
    catch { msg('本机草稿写入失败，请检查可用空间后重试。'); }
  };
  el('add').onclick = () => { addCut(); invalidate(); };
  el('cuts').oninput = invalidate;
  seek.oninput = () => { stop(); position(Number(seek.value)); };
  el('play').onclick = () => playing ? stop() : safelyPlay(Number(seek.value) >= total ? 0 : Number(seek.value));
  el('reload').onclick = () => void load(undefined, Array.from(courseList.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value));
  file.onchange = () => { const selected = Array.from(file.files ?? []); if (selected.length) void load(selected); file.value = ''; };
  el('dismiss').onclick = () => dialog.close();
  dialog.onclose = () => { ++loadId; stop(); void context?.close(); tracks = []; dialog.remove(); };
  void load();
}
