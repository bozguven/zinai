#!/usr/bin/env node
// ZinAI worker: the hands of the social media manager. Runs in GitHub Actions (.github/workflows/zinai-worker.yml).
//   node tools/worker/run.mjs work    edit the posts the panel chat queued (status "making"): pick the moment,
//                                     check Loi Évin, cut the 9:16 video with hook + end card, crop photos,
//                                     put the media on branch publish-media, mark the post approved (standing
//                                     approval since 18 Nov) and tell the team in the chat.
//   node tools/worker/run.mjs daily   the manager's morning round: plans empty days with received media,
//                                     asks the team in the chat for what is missing.
// Needs: ANTHROPIC_API_KEY (repo secret), GITHUB_TOKEN (given by Actions), ffmpeg (on the runner).
// Writes campaign.json and chat.json through GitHub's API (sha-checked), so it never fights the panel or the publisher.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const CLIENT = process.env.ZINAI_CLIENT || 'bosphore-sur-seine';
const REPO = process.env.GITHUB_REPOSITORY || 'bozguven/zinai';
const CAMPAIGN = `clients/${CLIENT}/campaign.json`;
const CHAT = `clients/${CLIENT}/chat.json`;
const OUT = path.join(ROOT, 'out', CLIENT);
const FONTS = path.join(ROOT, 'assets', 'fonts');
const MODEL = process.env.ZINAI_MODEL || 'claude-sonnet-5-5';
const KEY = process.env.ANTHROPIC_API_KEY;
const DRY = process.env.ZINAI_DRY === '1'; // local test: no GitHub writes, no Claude (loudest moment instead)
const log = (...a) => console.log('[worker]', ...a);
const paris = () => new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Paris' }).slice(0, 16);
const today = () => paris().slice(0, 10);

// ---------- GitHub contents (same read-modify-write as the panel) ----------
async function gh(p, init = {}) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/${p}`, { ...init, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28', ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
const b64e = (s) => Buffer.from(s, 'utf8').toString('base64');
async function readJSON(file, fallback) {
  if (DRY) { const f = path.join(ROOT, file); return { data: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : fallback, sha: null }; }
  try { const f = await gh(`contents/${file}?ref=main`); return { data: JSON.parse(Buffer.from(f.content, 'base64').toString('utf8')), sha: f.sha }; }
  catch (e) { if (/GitHub 404/.test(e.message)) return { data: fallback, sha: null }; throw e; }
}
async function mutateJSON(file, fallback, fn, message) {
  for (let k = 0; k < 4; k++) {
    const { data, sha } = await readJSON(file, fallback);
    const res = fn(data);
    if (DRY) { log('DRY write', file, message); return res; }
    try {
      await gh(`contents/${file}`, { method: 'PUT', body: JSON.stringify({ message: `${message} [zinai worker]`, content: b64e(JSON.stringify(data, null, 2) + '\n'), ...(sha ? { sha } : {}), branch: 'main' }) });
      return res;
    } catch (e) { if (!/GitHub 409|GitHub 422/.test(e.message) || k === 3) throw e; await new Promise((r) => setTimeout(r, 1500)); }
  }
}
const mutateCampaign = (fn, msg) => mutateJSON(CAMPAIGN, { items: [] }, (c) => { const r = fn(c); c.updated = today(); return r; }, msg);
// a chat message that fails to post (network blip) must never undo a finished post: retry once, then just log
const say = (text, items = [], extra = {}) => sayOnce(text, items, extra).catch(() => new Promise((r) => setTimeout(r, 4000)).then(() => sayOnce(text, items, extra))).catch((e) => log(`chat message not posted: ${e.message}`));
const sayOnce = (text, items = [], extra = {}) => mutateJSON(CHAT, { messages: [] }, (t) => {
  t.messages = t.messages || [];
  t.messages.push({ id: Math.random().toString(36).slice(2, 10), at: new Date().toISOString(), from: 'ZinAI', text, items, ...extra });
  t.messages = t.messages.slice(-300);
}, `chat: ${text.slice(0, 50)}`);

// ---------- Claude ----------
async function claude(content, system, max = 1200) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: max, system, messages: [{ role: 'user', content }] }),
  });
  if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const out = await r.json();
  const text = out.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  if (!text.trim()) log(`Claude gave no text (stop_reason: ${out.stop_reason})`);
  return text.trim() ? text : `[vide : ${out.stop_reason}]`;
}
// the model's JSON can break on a quote inside "reason": fall back to reading the fields one by one
const jsonIn = (s) => {
  const m = s.match(/\{[\s\S]*\}?/); if (!m) return null;
  try { return JSON.parse(m[0]); } catch {}
  const t = m[0], out = {};
  const seg = t.match(/"segments"\s*:\s*(\[\s*\[[\d.,\s\[\]]*\]\s*\])/); if (seg) try { out.segments = JSON.parse(seg[1]); } catch {}
  for (const k of ['start', 'end', 'rotate']) { const v = t.match(new RegExp(`"${k}"\\s*:\\s*(-?[\\d.]+)`)); if (v) out[k] = +v[1]; }
  for (const k of ['hook', 'reason']) { const v = t.match(new RegExp(`"${k}"\\s*:\\s*"([^"]*)`)); if (v) out[k] = v[1]; }
  const r = t.match(/"reject"\s*:\s*(true|false)/); out.reject = r ? r[1] === 'true' : false;
  for (const k of ['keep']) { const v = t.match(new RegExp(`"${k}"\\s*:\\s*(\\[[\\d,\\s]*\\])`)); if (v) try { out[k] = JSON.parse(v[1]); } catch {} }
  return out.segments || out.start != null || out.reject || out.keep ? out : null;
};

// ---------- media helpers ----------
const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', f]).toString());
async function download(url, dir, i) {
  let u = url;
  const drive = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([\w-]+)/);
  if (drive) u = `https://drive.usercontent.google.com/download?id=${drive[1]}&export=download&confirm=t`;
  // curl (with retries) copes with big Drive videos better than fetch
  const tmp = path.join(dir, `dl${i}`);
  let type = '';
  try { type = execFileSync('curl', ['-sSfL', '--retry', '4', '--retry-delay', '5', '--max-time', '900', '-o', tmp, '-w', '%{content_type}', u]).toString(); }
  catch (e) { throw new Error(`téléchargement impossible : ${url} (${String(e.stderr || e.message).slice(0, 120)})`); }
  if (type.includes('text/html')) throw new Error(`le lien n'est pas un fichier public : ${url}`);
  const buf = fs.readFileSync(tmp); fs.rmSync(tmp);
  // Drive sends application/octet-stream: tell the kind from the file's first bytes
  const sig = buf.subarray(4, 8).toString('latin1');
  let ext = sig === 'ftyp' || sig === 'moov' || sig === 'wide' || sig === 'mdat' || type.includes('video') ? '.mp4'
    : buf[0] === 0x89 && buf[1] === 0x50 ? '.png' : buf[0] === 0xff && buf[1] === 0xd8 ? '.jpg' : '.bin';
  let f = path.join(dir, `src${i}${ext}`);
  fs.writeFileSync(f, buf);
  // sound only (sound check, voice memo: m4a, mp3, wav…): no picture stream → kept as audio
  if (ext !== '.jpg' && ext !== '.png') {
    let st = [];
    try { st = probe(f).streams || []; } catch { throw new Error(`fichier illisible : ${url}`); }
    const hasV = st.some((x) => x.codec_type === 'video' && x.width), hasA = st.some((x) => x.codec_type === 'audio');
    const to = hasV ? (st.length === 1 && !hasA && ext === '.bin' ? '.jpg' : '.mp4') : hasA ? '.m4a' : null;
    if (!to) throw new Error(`fichier non reconnu : ${url}`);
    if (to !== ext) { const g = path.join(dir, `src${i}${to}`); fs.renameSync(f, g); f = g; }
  }
  return f;
}
const isVideo = (f) => /\.(mp4|mov)$/i.test(f);
const isAudio = (f) => /\.m4a$/i.test(f);
const jpgB64 = (f) => fs.readFileSync(f).toString('base64');

// loudness per 2-second block (dB), for the moment picker
function loudness(f, dur) {
  try {
    const out = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-vn', '-af', 'aresample=22050,asetnsamples=n=44100,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-'], { maxBuffer: 64e6 }).toString();
    return [...out.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -90 : +m[1])).slice(0, Math.ceil(dur / 2));
  } catch { return []; }
}
// contact sheets: one frame every `step` seconds, 5x4 per sheet, timestamp burned in
function sheets(f, dur, dir) {
  const step = Math.max(1, Math.ceil(dur / 60));
  const font = path.join(FONTS, 'FiraSansCondensed-Bold.ttf');
  ff(['-i', f, '-vf', `fps=1/${step},scale=320:-2,drawtext=fontfile=${font}:text='%{pts\\:hms}':x=6:y=6:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.6,tile=5x4`, '-q:v', '4', path.join(dir, 'sheet%02d.jpg')]);
  return { files: fs.readdirSync(dir).filter((x) => x.startsWith('sheet')).sort().map((x) => path.join(dir, x)), step };
}

// ---------- the editor ----------
function esc(s) { return String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019'); }
function txtFile(dir, name, s) { const f = path.join(dir, name); fs.writeFileSync(f, s); return f; }
function renderVideo({ src, start, end, hook, info, endLines, kind, dir, out, music, musicStart = 0 }) {
  const p = probe(src); const v = p.streams.find((s) => s.codec_type === 'video'); const hasA = p.streams.some((s) => s.codec_type === 'audio');
  const landscape = v.width > v.height * 1.05;
  const dur = end - start;
  const U = path.join(FONTS, 'Unbounded-Black.ttf'), F = path.join(FONTS, 'FiraSansCondensed-Bold.ttf');
  const base = landscape
    ? `[0:v]split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=30:3,eq=brightness=-0.12[bg];[b]scale=1080:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`
    : `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920`;
  const wrap = (t, n) => { const out = []; let cur = ''; for (const w of String(t || '').split(/\s+/).filter(Boolean)) { if ((cur + ' ' + w).trim().length > n && cur) { out.push(cur); cur = w; } else cur = (cur + ' ' + w).trim(); } if (cur) out.push(cur); return out; };
  const tEnd = Math.max(dur - 2.5, 3);
  const lines = (arr, font, size, y0, gap, enable, extra = '') => arr.map((t, k) => `drawtext=fontfile=${font}:textfile=${txtFile(dir, `t${Math.random().toString(36).slice(2, 8)}.txt`, t)}:fontsize=${size}:fontcolor=white:x=(w-text_w)/2:y=${y0}+${k * gap}${extra}:enable='${enable}'`);
  const hl = wrap(hook, 14).slice(0, 3);
  const el = endLines.flatMap((l) => l.split('\n'));
  const g = [
    `${base},setsar=1,fps=30`,
    ...lines(hl, U, hl.some((l) => l.length > 11) ? 76 : 90, 'h*0.16', 108, 'between(t,0.15,3.2)', ':borderw=3:bordercolor=black@0.35'),
    ...(info ? lines([info], F, 44, 'h-230', 0, `between(t,3.2,${tEnd})`, ':box=1:boxcolor=0x4F62AE@0.85:boxborderw=18') : []),
    `drawbox=x=0:y=0:w=iw:h=ih:color=0x4F62AE@1:t=fill:enable='gte(t,${tEnd})'`,
    ...el.map((t, k) => lines([t], k < 2 ? U : F, k === 0 ? 70 : k === 1 ? 58 : 56, `(h-${el.length * 92})/2`, 0, `gte(t,${tEnd})`, `+${k * 92}`)[0]),
  ].filter(Boolean).join(',');
  const args = ['-ss', String(start), '-t', String(dur), '-i', src];
  // the team's music replaces the camera sound, from the second they asked for
  if (music) args.push('-ss', String(musicStart), '-t', String(dur), '-i', music);
  else if (!hasA) args.push('-f', 'lavfi', '-t', String(dur), '-i', 'anullsrc=r=44100:cl=stereo');
  const aIn = music || !hasA ? '1:a' : '0:a';
  ff([...args, '-filter_complex', `${g}[v];[${aIn}]apad,atrim=0:${dur},afade=t=in:d=${music ? 0.3 : 0},afade=t=out:st=${Math.max(dur - (music ? 1.5 : 0.8), 0)}:d=${music ? 1.5 : 0.8}[au]`, '-map', '[v]', '-map', '[au]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-movflags', '+faststart', '-t', String(dur), out]);
  return out;
}
// a video the team already edited: only made Instagram-ready (9:16 1080x1920, H.264/AAC), nothing cut or added
function renderAsIs({ src, out }) {
  const p = probe(src); const hasA = p.streams.some((s) => s.codec_type === 'audio');
  const vf = '[0:v]split[a][b];[a]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=30:3,eq=brightness=-0.12[bg];[b]scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30[v]';
  // + 3 s poster end card (assets/endcard-edition-2.jpg) while the sound fades out
  const D = Math.min(+p.format.duration, 86), E = 3, end = path.join(ROOT, 'assets', 'endcard-edition-2.jpg');
  const args = ['-i', src, '-loop', '1', '-t', String(E), '-i', end];
  if (!hasA) args.push('-f', 'lavfi', '-t', String(D + E), '-i', 'anullsrc=r=44100:cl=stereo');
  const vfx = vf.replace('fps=30[v]', `fps=30,trim=0:${D},setpts=PTS-STARTPTS[m]`) +
    `;[1:v]scale=1080:1920,setsar=1,fps=30,fade=t=in:d=0.4[e];[m][e]concat=n=2:v=1:a=0[v]` +
    `;[${hasA ? '0:a' : '2:a'}]apad,atrim=0:${D + E},afade=t=out:st=${D + E - 2.5}:d=2.5[a]`;
  ff([...args, '-filter_complex', vfx, '-map', '[v]', '-map', '[a]', '-t', String(D + E),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-movflags', '+faststart', out]);
  return out;
}
// sound + stills → 9:16 video (each still fitted over its blurred self), then the poster end card while the sound fades
function renderAudioReel({ audio, start = 0, seconds = 25, stills, out }) {
  const total = +probe(audio).format.duration;
  const D = Math.max(5, Math.min(seconds, total - start)), E = 3, per = D / stills.length;
  const end = path.join(ROOT, 'assets', 'endcard-edition-2.jpg');
  const args = []; stills.forEach((f) => args.push('-loop', '1', '-t', per.toFixed(2), '-i', f));
  args.push('-loop', '1', '-t', String(E), '-i', end, '-ss', String(start), '-i', audio);
  const n = stills.length, parts = [];
  let fc = '';
  for (let k = 0; k < n; k++) {
    fc += `[${k}:v]split[a${k}][b${k}];[a${k}]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=30:3,eq=brightness=-0.12[g${k}];[b${k}]scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos[f${k}];[g${k}][f${k}]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30,fade=t=in:d=0.3[s${k}];`;
    parts.push(`[s${k}]`);
  }
  fc += `[${n}:v]scale=1080:1920,setsar=1,fps=30,fade=t=in:d=0.4[e];${parts.join('')}[e]concat=n=${n + 1}:v=1:a=0[v];[${n + 1}:a]apad,atrim=0:${D + E},afade=t=out:st=${D + E - 2.5}:d=2.5[au]`;
  ff([...args, '-filter_complex', fc, '-map', '[v]', '-map', '[au]', '-t', String(D + E),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-movflags', '+faststart', out]);
  return D;
}
function renderImage({ src, kind, out }) {
  const [w, h] = kind === 'story' ? [1080, 1920] : [1080, 1350];
  ff(['-i', src, '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`, '-frames:v', '1', '-q:v', '2', out]);
  return out;
}

const SYS_EDIT = `Tu es le monteur de ZinAI pour Bosphore sur Seine (soirée Istanbul → Paris). Tu choisis le meilleur moment d'une vidéo de concert pour un Reel ou une story Instagram.
Règles absolues :
- Loi Évin : AUCUN verre, gobelet, bouteille, canette ou boisson visible dans le moment choisi. Si tu vois une boisson, choisis un autre moment ; s'il n'y en a pas sans boisson, réponds reject.
- Les 3 premières secondes décident : commence sur un geste fort, un visage, un pic de musique (les blocs les plus forts en dB aident), pas sur un plan vide.
- Le hook : 2 à 5 mots en français, à l'image, sans nom d'artiste que tu ne connais pas, sans point d'exclamation, sans emoji.
- Tu peux monter 1 à 4 plans propres (chacun d'au moins 2 s) pour atteindre la durée voulue, si un seul plan sans boisson ne suffit pas. Préfère cela à un reject.
- Si l'image est couchée (filmée à la verticale mais enregistrée de côté : sol sur un bord gauche ou droit, gens allongés), ajoute "rotate": 90 (à tourner dans le sens des aiguilles d'une montre), -90 (dans l'autre sens) ou 180 (à l'envers). Sinon "rotate": 0.
- Si l'équipe donne sa propre musique, le son de la caméra est remplacé : ignore le volume, choisis sur l'image (chaleur, sourires, gens ensemble, lumière).
Pas de guillemets droits (") dans tes textes : utilise « ». « reason » : deux phrases au plus.
Réponds seulement en JSON : {"segments": [[début, fin], ...], "rotate": 0, "hook": "...", "reject": false, "reason": "pourquoi ces plans"} ou {"reject": true, "reason": "ce qui pose problème, précisément"}.`;
const SYS_IMG = `Tu vérifies des photos pour Instagram (Bosphore sur Seine). Loi Évin : aucune boisson, verre, gobelet, bouteille ou canette visible. Floues ou ratées : à écarter.
Réponds seulement en JSON : {"keep": [indices des photos à garder, dans le meilleur ordre, la plus forte d'abord], "drop": [{"i": indice, "why": "..."}]}`;

async function pickMoment(src, dur, want, item, dir, withMusic = false, maxSheets = 6) {
  const L = loudness(src, dur);
  if (DRY || !KEY) { // local test only: loudest window
    let best = 0, bi = 0; const n = Math.max(1, Math.round(want / 2));
    for (let k = 0; k + n <= L.length; k++) { const s = L.slice(k, k + n).reduce((a, b) => a + b, 0); if (k === 0 || s > best) { best = s; bi = k; } }
    return { start: bi * 2, end: Math.min(dur, bi * 2 + want), hook: item.hook || '', reject: false, reason: 'moment le plus fort (test local)' };
  }
  const { files, step } = sheets(src, dur, dir);
  const content = [
    ...files.slice(0, maxSheets).flatMap((f, k) => [{ type: 'text', text: `Planche ${k + 1} (une image toutes les ${step} s, l'heure est écrite en haut à gauche) :` }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpgB64(f) } }]),
    { type: 'text', text: `Durée totale : ${dur.toFixed(1)} s. Volume par bloc de 2 s (dB, du début à la fin) : ${L.map((x) => Math.round(x)).join(', ')}.
Post : ${item.format} « ${item.title} ». Durée voulue : environ ${want} s (entre ${Math.round(want * 0.7)} et ${Math.round(want * 1.3)}).
${withMusic ? "La musique de l'équipe remplace le son : choisis sur l'image seulement.\n" : ''}${item.job?.hint ? `Ce que l'équipe a demandé : ${item.job.hint}` : ''}${item.job?.hook ? `\nHook proposé par ZinAI (garde-le s'il colle au moment) : ${item.job.hook}` : ''}` },
  ];
  let reply = '';
  for (let k = 0; k < 2; k++) {
    reply = await claude(k === 0 ? content : content.slice(Math.max(0, content.length - 1 - 2 * 3)), SYS_EDIT, 4000); // 2nd try: last 3 sheets only
    try { const m = jsonIn(reply); if (m) return m; } catch {}
  }
  return { reject: true, reason: `réponse du monteur illisible : ${reply.slice(0, 160)}` };
}
async function checkImages(files) {
  if (DRY || !KEY) return { keep: files.map((_, k) => k), drop: [] };
  const content = [...files.slice(0, 10).flatMap((f, k) => [{ type: 'text', text: `Photo ${k} :` }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpgB64(f) } }]), { type: 'text', text: 'Quelles photos garder, dans quel ordre ?' }];
  return jsonIn(await claude(content, SYS_IMG, 400)) || { keep: files.map((_, k) => k), drop: [] };
}

// ---------- one post ----------
const blockersOf = (i) => [/À CONFIRMER/.test([i.caption_fr, i.text_fr].join(' ')) ? 'une info à confirmer dans le texte' : null].filter(Boolean);
async function make(item, c) {
  const id = item.id, dir = fs.mkdtempSync(path.join(os.tmpdir(), `zw-${id}-`));
  const job = item.job || {};
  const ev = c.event || {};
  const evDate = ev.date ? new Date(ev.date + 'T12:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }) : '';
  const venue = (ev.venue || '').split(',')[0];
  const info = job.info ?? [ev.date ? new Date(ev.date + 'T12:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' }) : '', venue, 'billets en bio'].filter(Boolean).join(' · ');
  const endLines = [(ev.name || 'Bosphore sur Seine').replace(/ - /, '\n'), evDate.charAt(0).toUpperCase() + evDate.slice(1), venue, 'Billets : lien en bio'].filter(Boolean);
  const srcs = [];
  for (const [k, s] of (job.sources || []).entries()) srcs.push({ ...s, file: await download(s.url, dir, k) });
  if (!srcs.length) throw new Error('aucun média à monter');
  const vids = srcs.filter((s) => isVideo(s.file)), auds = srcs.filter((s) => isAudio(s.file)), imgs = srcs.filter((s) => !isVideo(s.file) && !isAudio(s.file));
  const visuals = [], notes = [];
  fs.mkdirSync(path.join(OUT, 'video'), { recursive: true }); fs.mkdirSync(path.join(OUT, 'img'), { recursive: true });
  if (job.asis && vids.length) {
    const name = `${item.format === 'reel' ? 'reel' : 'st'}-${id.toLowerCase()}`;
    renderAsIs({ src: vids[0].file, out: path.join(OUT, 'video', `${name}.mp4`) });
    visuals.push(`video:${name}`); notes.push('vidéo de l’équipe publiée telle quelle');
  } else if (['reel', 'story'].includes(item.format) && auds.length && !vids.length) {
    // a sound (sound check…) becomes a Reel over the team's photos, or over the poster if none came with it
    let stills = [];
    if (imgs.length) {
      const prepared = imgs.map((s, k) => { const f = path.join(dir, `in${k}.jpg`); ff(['-i', s.file, '-vf', 'scale=1080:-2', '-frames:v', '1', '-q:v', '3', f]); return f; });
      const chk = await checkImages(prepared);
      (chk.drop || []).forEach((d) => notes.push(`photo écartée : ${d.why}`));
      stills = (chk.keep || []).filter((k) => prepared[k]).map((k) => prepared[k]).slice(0, 8);
    }
    if (!stills.length) { stills = [path.join(ROOT, 'assets', 'affiche-edition-2.jpg')]; notes.push('sur l’affiche (pas de photo jointe)'); }
    const name = `${item.format === 'reel' ? 'reel' : 'st'}-${id.toLowerCase()}`;
    const D = renderAudioReel({ audio: auds[0].file, start: +(auds[0].start || 0), seconds: job.seconds || (item.format === 'reel' ? 25 : 15), stills, out: path.join(OUT, 'video', `${name}.mp4`) });
    visuals.push(`video:${name}`); notes.push(`son de ${Math.round(D)} s sur ${stills.length} image${stills.length > 1 ? 's' : ''}`);
  } else if (['reel', 'story'].includes(item.format) && vids.length) {
    let s = vids[0]; let dur = +probe(s.file).format.duration;
    const music = auds[0]?.file;
    const mt = String(job.music_start ?? auds[0]?.start ?? (job.hint || '').match(/(\d{1,2}:\d{2})/)?.[1] ?? 0);
    const musicStart = mt.includes(':') ? mt.split(':').reduce((a, b) => a * 60 + +b, 0) : +mt || 0;
    const want = item.format === 'reel' ? Math.min(job.seconds || 16, Math.max(6, dur)) : Math.min(job.seconds || 12, Math.max(5, dur));
    let m = Array.isArray(job.segments) && job.segments.length ? { segments: job.segments, hook: job.hook || '', rotate: job.rotate || 0 } : s.start != null && s.end != null ? { start: +s.start, end: +s.end, hook: job.hook || '' } : await pickMoment(s.file, dur, want, item, dir, !!music);
    if (!m || m.reject) return { rejected: m?.reason || 'pas de moment utilisable' };
    const rot = +(job.rotate ?? m.rotate ?? 0);
    if (rot && !(Array.isArray(m.segments) && m.segments.length)) m.segments = [[+m.start, +m.end]];
    if (Array.isArray(m.segments) && m.segments.length) {
      // join the chosen clean shots into one clip, then edit it as one moment
      const segs = m.segments.map(([a, b]) => [Math.max(0, +a), Math.min(dur, +b)]).filter(([a, b]) => b - a >= 1.5).slice(0, 4);
      if (!segs.length) return { rejected: m.reason || 'pas de plan utilisable' };
      const joined = path.join(dir, 'joined.mp4'), hasA0 = probe(s.file).streams.some((x) => x.codec_type === 'audio');
      const fc = segs.map(([a, b], k) => `[0:v]trim=${a}:${b},setpts=PTS-STARTPTS${rot === 90 ? ',transpose=1' : rot === -90 || rot === 270 ? ',transpose=2' : rot === 180 ? ',hflip,vflip' : ''}[v${k}]` + (hasA0 ? `;[0:a]atrim=${a}:${b},asetpts=PTS-STARTPTS[a${k}]` : '')).join(';') +
        `;${segs.map((_, k) => `[v${k}]` + (hasA0 ? `[a${k}]` : '')).join('')}concat=n=${segs.length}:v=1:a=${hasA0 ? 1 : 0}[v]` + (hasA0 ? '[a]' : '');
      ff(['-i', s.file, '-filter_complex', fc, '-map', '[v]', ...(hasA0 ? ['-map', '[a]'] : []), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', ...(hasA0 ? ['-c:a', 'aac'] : []), joined]);
      s = { ...s, file: joined }; dur = +probe(joined).format.duration; m.start = 0; m.end = dur;
      notes.push(`${segs.length} plan${segs.length > 1 ? 's' : ''} : ${segs.map(([a, b]) => `${Math.round(a)}–${Math.round(b)} s`).join(', ')}${rot ? ` (image redressée de ${rot}°)` : ''}`);
    }
    if (!Number.isFinite(+m.start) || !Number.isFinite(+m.end)) return { rejected: m.reason || 'pas de moment utilisable' };
    m.start = Math.max(0, Math.min(m.start, dur - 3)); m.end = Math.min(dur, Math.max(m.end, m.start + 4));
    const name = `${item.format === 'reel' ? 'reel' : 'st'}-${id.toLowerCase()}`;
    renderVideo({ src: s.file, start: m.start, end: m.end + 2.5 > dur ? m.end : m.end + 2.5, hook: m.hook || job.hook || '', info, endLines, kind: item.format, dir, out: path.join(OUT, 'video', `${name}.mp4`), music, musicStart });
    if (music) notes.push(`musique de l'équipe à partir de ${Math.floor(musicStart / 60)}:${String(Math.round(musicStart % 60)).padStart(2, '0')}`);
    visuals.push(`video:${name}`);
    notes.push(`moment ${Math.round(m.start)}–${Math.round(m.end)} s${m.hook ? `, hook « ${m.hook} »` : ''}${m.reason ? ` (${m.reason})` : ''}`);
  } else if (imgs.length) {
    const prepared = imgs.map((s, k) => { const f = path.join(dir, `in${k}.jpg`); ff(['-i', s.file, '-vf', 'scale=1080:-2', '-frames:v', '1', '-q:v', '3', f]); return f; });
    const chk = await checkImages(prepared);
    const order = (chk.keep || []).filter((k) => prepared[k]);
    (chk.drop || []).forEach((d) => notes.push(`photo écartée : ${d.why}`));
    const n = item.format === 'carousel' ? Math.min(10, order.length) : 1;
    if (!n || (item.format === 'carousel' && n < 2)) return { rejected: `pas assez de photos utilisables${chk.drop?.length ? ' (' + chk.drop.map((d) => d.why).join(' ; ') + ')' : ''}` };
    order.slice(0, n).forEach((k, j) => { const name = `img/${id.toLowerCase()}-${j + 1}`; renderImage({ src: prepared[k], kind: item.format, out: path.join(OUT, `${name}.jpg`) }); visuals.push(name); });
    notes.push(`${n} photo${n > 1 ? 's' : ''}`);
  } else throw new Error(`format ${item.format} : il faut ${['reel', 'story'].includes(item.format) ? 'une vidéo ou un son' : 'des photos'}`);
  return { visuals, notes };
}

function uploadMedia() {
  if (DRY) { log('DRY: would upload approved media to publish-media'); return; }
  execFileSync('bash', ['tools/publish/upload-media.sh'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env } });
}
const when = (i) => `${new Date(i.date + 'T12:00:00').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })} à ${i.time}`;

async function work() {
  const { data: c } = await readJSON(CAMPAIGN, { items: [] });
  if (c.paused) log('publishing paused: editing anyway, posts wait for « reprends »');
  const todo = c.items.filter((i) => i.status === 'making' && (!i.job?.status || i.job.status === 'queued' || (i.job.status === 'running' && Date.now() - Date.parse(i.job.started || 0) > 40 * 60e3)));
  log(`${todo.length} post(s) à monter`);
  for (const item of todo) {
    await mutateCampaign((cc) => { const i = cc.items.find((x) => x.id === item.id); if (i?.job) { i.job.status = 'running'; i.job.started = new Date().toISOString(); } }, `start ${item.id}`);
    try {
      const r = await make(item, c);
      if (r.rejected) {
        await mutateCampaign((cc) => { const i = cc.items.find((x) => x.id === item.id); i.status = 'draft'; i.job.status = 'failed'; i.job.error = r.rejected; i.needs = [...new Set([...(i.needs || []), `un autre média : ${r.rejected}`])]; }, `rejected ${item.id}`);
        await say(`Je n'ai pas pu faire « ${item.title} » : ${r.rejected}. Envoyez-moi une autre vidéo ou d'autres photos et je le refais.`, [item.id]);
        continue;
      }
      const block = blockersOf(item);
      const done = await mutateCampaign((cc) => {
        const i = cc.items.find((x) => x.id === item.id);
        if (!i || i.status !== 'making') return null; // stopped or retired meanwhile
        i.visuals = r.visuals; i.job.status = 'done'; i.job.done = new Date().toISOString(); i.job.notes = r.notes;
        i.needs = (i.needs || []).filter((n) => !/montage|média|vidéo|photo/i.test(n));
        if (block.length) { i.status = 'draft'; i.needs = [...new Set([...i.needs, ...block])]; }
        else { i.status = 'approved'; i.approval = `standing approval (18 Nov 2026), made by ZinAI ${today()}`; }
        return { ...i };
      }, `made ${item.id}`);
      if (!done) continue;
      if (done.status === 'approved') {
        execFileSync('git', ['pull', '-q', '--rebase', 'origin', 'main'], { cwd: ROOT, stdio: 'inherit' });
        uploadMedia();
        const hours = (Date.parse(`${done.date}T${done.time}:00+01:00`) - Date.now()) / 36e5;
        await say(c.paused ? `« ${done.title} » est prêt (${r.notes.join(' · ')}). Les publications sont en pause : il partira ${when(done)} dès que vous me dites « reprends ».` : `« ${done.title} » est prêt : il part ${when(done)}${hours < 12 ? ` (dans ${Math.max(0, Math.round(hours))} h)` : ''}, sauf si vous me dites non. ${r.notes.join(' · ')}.`, [done.id]);
      } else {
        await say(`« ${done.title} » est monté, mais il me manque : ${block.join(', ')}. Dites-le moi et il partira ${when(done)}.`, [done.id]);
      }
    } catch (e) {
      log('error', item.id, e.message);
      await mutateCampaign((cc) => { const i = cc.items.find((x) => x.id === item.id); if (i) { i.status = 'draft'; i.job.status = 'failed'; i.job.error = e.message.slice(0, 300); } }, `failed ${item.id}`);
      await say(`Souci technique sur « ${item.title} » : ${e.message.slice(0, 200)}. Je réessaie si vous me le redemandez.`, [item.id]);
    }
  }
}

// ---------- the morning round ----------
// ZinAI looks at the days left, what is planned, what it received and what the team posted, then plans posts
// itself with received media and tells the team in the chat what it is missing. New posts go through work().
async function daily() {
  if (!KEY) { log('no ANTHROPIC_API_KEY'); return; }
  const read = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } };
  const { data: c } = await readJSON(CAMPAIGN, { items: [] });
  if (c.paused) { log('paused: no morning round'); return; }
  const { data: t } = await readJSON(CHAT, { messages: [] });
  const plan = c.items.filter((i) => i.status !== 'retired' && (i.date === 'trigger' || i.date >= today())).map((i) => `- ${i.id} · ${i.date} ${i.time || ''} · ${i.format} · ${i.status} · ${i.title}${i.needs?.length ? ' · manque : ' + i.needs.join(', ') : ''}`).join('\n');
  const used = new Set(c.items.flatMap((i) => (i.job?.sources || []).map((s) => s.url)));
  const inbox = (c.inbox || []).map((m) => `- ${used.has(m.url) ? '(déjà utilisé) ' : ''}${m.kind} · ${m.note || m.name || ''} · ${m.url}`).join('\n') || '(rien)';
  let posted = ''; try { posted = (JSON.parse(read(`clients/${CLIENT}/reports/instagram-recent.json`)).posts || []).slice(0, 10).map((m) => `- ${m.timestamp.slice(0, 16)} · ${m.by} · ${(m.caption || '').split('\n')[0].slice(0, 90)}`).join('\n'); } catch {}
  const sales = read(`clients/${CLIENT}/reports/sales.csv`).trim().split('\n').slice(-5).join('\n');
  const chat = (t.messages || []).slice(-15).map((m) => `${m.from} : ${m.text}`).join('\n');
  const system = `Tu es ZinAI, le social media manager de Bosphore sur Seine. Ce matin tu fais ta tournée : tu regardes les jours qui restent, tu remplis les trous du plan avec les médias reçus, et tu dis à l'équipe (Ali, Ruşan, Bertuğ) ce qu'il te manque. Tu ne poses qu'une ou deux questions précises.
Règles : ne jamais inventer de fait (sinon [À CONFIRMER]) ; ne jamais refaire ce que l'équipe a posté ; Loi Évin ; légendes en français dans la voix ci-dessous ; un Reel par jour environ dans les 10 derniers jours, 18h30 ; posts 13h ; stories 12h ou 20h ; pas deux posts à moins de 3 h ; n'utilise que des médias « reçus » pas encore utilisés.
=== BRIEF ===\n${read(`clients/${CLIENT}/brief.md`)}\n=== VOIX ===\n${read('.claude/skills/voix-horde/SKILL.md')}`;
  const ask = `Aujourd'hui : ${paris()} (Paris).\n=== PLAN ===\n${plan}\n=== MÉDIAS REÇUS ===\n${inbox}\n=== DERNIERS POSTS (team = l'équipe) ===\n${posted}\n=== VENTES ===\n${sales || '(pas de chiffres)'}\n=== DERNIERS MESSAGES DU CHAT ===\n${chat || '(rien)'}
Réponds seulement en JSON :
{"message": "ton message du matin à l'équipe, 2 à 5 phrases, en français : ce qui part aujourd'hui et demain, ce que tu viens de préparer, ce qu'il te manque",
 "new_posts": [{"date":"YYYY-MM-DD","time":"HH:MM","format":"reel|post|carousel|story","title":"...","caption_fr":"... (pas pour une story)","text_fr":"... (story)","sources":["liens des médias reçus à utiliser"],"hook":"2 à 5 mots pour un Reel","hint":"quel moment chercher"}]}
new_posts peut être vide. Maximum 3.`;
  const out = jsonIn(await claude([{ type: 'text', text: ask }], system, 3000));
  if (!out) { log('no answer'); return; }
  const ids = [];
  for (const p of (out.new_posts || []).slice(0, 3)) {
    const sources = (p.sources || []).filter((u) => /^https:\/\//.test(u)).map((url) => ({ url }));
    if (!sources.length || !/^\d{4}-\d{2}-\d{2}$/.test(p.date) || p.date < today()) continue;
    const id = `Z${p.date.slice(5).replace('-', '')}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    ids.push(id);
    await mutateCampaign((cc) => {
      cc.items.push({ id, date: p.date, time: p.time, format: p.format, mode: 'auto', channel: p.format === 'reel' ? 'instagram + tiktok + youtube shorts' : 'instagram',
        title: p.title, ...(p.caption_fr ? { caption_fr: p.caption_fr } : {}), ...(p.text_fr ? { text_fr: p.text_fr } : {}),
        visuals: [], needs: [], status: 'making', made_by: 'ZinAI (tournée du matin)', job: { status: 'queued', sources, hook: p.hook || '', hint: p.hint || '' } });
    }, `daily plan ${id}`);
  }
  await say(out.message || 'Bonjour !', ids);
  if (ids.length) await work();
}

const cmd = process.argv[2] || 'work';
if (cmd === 'work') await work();
else if (cmd === 'daily') await daily();
else if (cmd === 'test') { // local: node tools/worker/run.mjs test <video> [reel|story]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-test-'));
  const src = process.argv[3]; const dur = +probe(src).format.duration;
  const m = await pickMoment(src, dur, 16, { format: 'reel', title: 'test' }, dir);
  log('moment', m);
  const out = path.join(OUT, 'video', 'reel-test.mp4'); fs.mkdirSync(path.dirname(out), { recursive: true });
  renderVideo({ src, start: m.start, end: Math.min(dur, m.end + 2.5), hook: 'Ce soir-là, à Paris', info: '19 décembre · Nanna · billets en bio', endLines: ['Bosphore sur Seine', 'Edition II', 'Samedi 19 décembre', 'Nanna', 'Billets : lien en bio'], kind: 'reel', dir, out });
  log('rendered', out);
}
