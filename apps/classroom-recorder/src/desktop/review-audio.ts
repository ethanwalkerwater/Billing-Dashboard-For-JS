/** Times are on the captured audio timeline. Pauses without samples consume no time. */
export const RATE = 16000;
export type Cut = { end: number; start: number };
export type Track = { name: string; pcm: Int16Array; peaks: number[]; hash: string };
export const duration = (t: Track) => t.pcm.length / RATE;
export const stamp = (s: number) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s) % 60].map(x => String(x).padStart(2, '0')).join(':');
export function parseStamp(value: string) {
  if (!/^\d{2,}:[0-5]\d:[0-5]\d$/.test(value.trim())) return NaN;
  const [h, m, s] = value.trim().split(':').map(Number);
  return h * 3600 + m * 60 + s;
}
export function validCuts(cuts: Cut[], total: number) {
  let last = 0;
  return cuts.length > 0 && cuts.every(({ end, start }) => {
    const ok = Number.isInteger(end) && Number.isInteger(start) && last < end && end <= start && start < total;
    last = start;
    return ok;
  });
}
export async function decodeTrack(name: string, bytes: ArrayBuffer): Promise<Track> {
  const hashBytes = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(hashBytes), n => n.toString(16).padStart(2, '0')).join('');
  const decoded = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(bytes);
  const channels = Array.from({length: decoded.numberOfChannels}, (_, i) => decoded.getChannelData(i));
  const pcm = new Int16Array(decoded.length);
  const peaks: number[] = [];
  const step = RATE / 4;
  for (let i = 0; i < pcm.length; i += step) {
    let energy = 0;
    for (let j = i; j < Math.min(i + step, pcm.length); j++) {
      let sample = channels[0][j];
      for (let c = 1; c < channels.length; c++) sample += channels[c][j];
      sample = Math.max(-1, Math.min(1, sample / channels.length));
      pcm[j] = Math.round(sample * 32767);
      energy += sample * sample;
    }
    peaks.push(Math.sqrt(energy / Math.min(step, pcm.length - i)));
  }
  return { name, hash, pcm, peaks };
}
export function suggestions(tracks: Track[]) {
  const seams: { at: number; why: string }[] = [], pauses: { at: number; why: string; length: number }[] = [];
  let offset = 0;
  for (const t of tracks) {
    if (offset) seams.push({at: Math.round(offset), why: '下一份原录音开始'});
    let before = -1;
    for (let i = 0; i < t.peaks.length; i++) {
      if (t.peaks[i] < .025) continue;
      const gap = (i - before - 1) / 4;
      if (before >= 0 && gap >= 2 && gap <= 300) {
        pauses.push({at: Math.round(offset + i / 4), why: '约 ' + Math.round(gap) + ' 秒低音量后再次有声', length: gap});
      }
      before = i;
    }
    offset += duration(t);
  }
  const best = pauses.sort((a, b) => b.length - a.length).slice(0, 5);
  return [...seams, ...best].filter((v, i, all) => v.at > 0 && v.at < offset && all.findIndex(c => c.at === v.at) === i).sort((a,b) => a.at - b.at);
}
export function samples(tracks: Track[], a: number, b: number) {
  const total = tracks.reduce((n,t) => n + t.pcm.length, 0);
  const first = Math.max(0, Math.min(total, Math.round(a * RATE)));
  const last = Math.max(first, Math.min(total, Math.round(b * RATE)));
  const pcm = new Int16Array(last - first);
  let offset = 0;
  for (const track of tracks) {
    const from = Math.max(first, offset), to = Math.min(last, offset + track.pcm.length);
    if (from < to) pcm.set(track.pcm.subarray(from - offset, to - offset), from - first);
    offset += track.pcm.length;
  }
  return pcm;
}
export function wav(pcm: Int16Array) {
  const bytes = new Uint8Array(44 + pcm.byteLength);
  const header = new DataView(bytes.buffer);
  const tag = (i: number, s: string) => bytes.set(new TextEncoder().encode(s), i);
  tag(0,'RIFF'); header.setUint32(4, bytes.length - 8, true); tag(8,'WAVE'); tag(12,'fmt ');
  header.setUint32(16,16,true); header.setUint16(20,1,true); header.setUint16(22,1,true);
  header.setUint32(24,RATE,true); header.setUint32(28,RATE*2,true); header.setUint16(32,2,true); header.setUint16(34,16,true);
  tag(36,'data'); header.setUint32(40,pcm.byteLength,true);
  for (let i=0;i<pcm.length;i++) header.setInt16(44+i*2,pcm[i],true);
  return bytes;
}
