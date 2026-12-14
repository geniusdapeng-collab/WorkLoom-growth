/** Local-only regression fixtures. Media is generated for the test and never submitted. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { assertFilmClock, checkSourceClock, filmClock, readFilmClock } from '../../bundles/ai-video/connectors/post-bridge/film-clock.mjs';
import { inspectGenerationManifest } from './generation-quality.mjs';

const root = resolve(import.meta.dirname, '../..');
const ffmpeg = process.env.WL_FFMPEG || 'ffmpeg', ffprobe = process.env.WL_FFPROBE || 'ffprobe';
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const project = 'CLOCK';
function media(...args) {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-n', ...args], { encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function fixture(t, durations, platform = '通用') {
  const dir = mkdtempSync(join(tmpdir(), 'film 时间轨-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work'), out = join(dir, 'delivery'), shots = join(dir, 'shots.json');
  const clips = join(work, 'clips', project), temp = join(dir, 'temp');
  mkdirSync(temp);
  const doc = {
    title: '古诗视听', aspect: '16:9', resolution: '480p',
    durationSeconds: durations.reduce((a,b) => a+b, 0),
    metadata: { brief: { platform, productionRequirements: { openWithCover: false, coverDelivery: 'none' } } },
    shots: durations.map((duration, index) => ({
      shotId: 'S' + (index + 1), duration, dialogue: [],
      scene: '湖中木舟', ...(index ? { action: '芦苇间露出一弯月色' } : { composition: '绿柳掩去桥上行人' }),
    })),
  };
  write(shots, doc);
  const sources = doc.shots.map(shot => join(clips, shot.shotId + '.mp4'));
  const prepare = (extra = 1) => {
    mkdirSync(clips, { recursive: true });
    for (const [i, duration] of durations.entries()) {
      const seconds = (duration * 24 + extra) / 24;
      media('-f', 'lavfi', '-i', `color=c=0x40${i + 21}50:s=854x480:r=24:d=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=${220 + i * 110}:sample_rate=48000:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', sources[i]);
    }
  };
  const env = {
    HOME: dir, TMPDIR: temp, PATH: process.env.PATH, LLM_PROVIDER: 'mock', WORKLOOM_FILM_BUDGET_RELAY: '1',
    WORKLOOM_BGM_DISCOVER: '0', WL_FFMPEG: ffmpeg, WL_FFPROBE: ffprobe,
  };
  const invoke = (stages, ...args) => {
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/tools/full-chain-film.mts',
      '--project', project, '--work-dir', work, '--out', out, '--shots', shots, '--stages', stages,
      '--assembly-mode', 'post-only', '--assembly-reason', '离线自动化测试合成输入', '--native-audio', '1',
      '--fps', '24', '--xfade', '0', '--no-danmaku', ...args], { env, cwd: root, encoding: 'utf8', timeout: 150_000 });
    assert.ifError(res.error);
    assert.equal(existsSync(join(work, 'video-submissions')), false);
    return { status: res.status, log: res.stdout + res.stderr };
  };
  const rows = () => readFileSync(join(work, 'logs', project, 'stages.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { dir, work, out, shots, sources, prepare, env, invoke, rows };
}

test('absolute frame boundaries conserve fractional cuts, selected transitions and audio samples', () => {
  const cut = filmClock(Array(6).fill(25 / 24), 30);
  assert.equal(cut.programmeFrames, 188);
  assert.equal(cut.shots.reduce((n, shot) => n + shot.samples, 0), 300800);
  const mixed = filmClock([5, 7, 10, 5, 3], 24, { overlapSeconds: .18, enteringShots: [2, 4] });
  assert.deepEqual(mixed.shots.map(shot => shot.startFrame), [0, 116, 284, 520, 640]);
  assert.equal(mixed.programmeFrames, 712);
  assert.throws(() => filmClock([], 24), /ARGUMENT/);
  assert.throws(() => filmClock([5, 0], 24), /DURATION/);
  assert.throws(() => filmClock([1, 1], 24, { declaredSeconds: 3 }), /TOTAL_CONFLICT/);
  assert.throws(() => filmClock([1, 1, 1], 24, { overlapSeconds: .5 }), /EXCEEDS_SHOT/);
  assert.throws(() => filmClock([1, 1], 24, { overlapSeconds: .01 }), /BELOW_ONE_FRAME/);
});

test('the clock rejects short, locked, audio-less and off-by-one inputs', () => {
  const target = filmClock([5], 24).shots[0];
  const source = { fps: 24, frames: 121, videoSeconds: 121 / 24, videoStart: 0, audioSeconds: 121 / 24, audioStart: 0 };
  assert.throws(() => checkSourceClock(source, target, 24, 'S1', { lockTrim: true }), /LOCKED/);
  assert.throws(() => checkSourceClock({ ...source, frames: 119 }, target, 24, 'S1'), /SOURCE_SHORT/);
  for (const audioSeconds of [null, 4.99]) assert.throws(() =>
    checkSourceClock({ ...source, audioSeconds }, target, 24, 'S1', { requireAudio: true }), /AUDIO_SHORT/);
  assert.throws(() => assertFilmClock(source, 120, 24), /VIDEO_CLOCK/);
  assert.throws(() => assertFilmClock({ ...source, audioSeconds: 5 }, 121, 24), /AUDIO_CLOCK/);
  assert.equal(checkSourceClock(source, target, 24, 'S1').trimmedFrames, 1);
});

test('post-only assembly attaches its measured frame clock, playback and cut audit to the published bytes', {timeout:180000},async t=>{
  const f=fixture(t,[1,2]); f.prepare();
  const before=f.sources.map(digest);
  const run=f.invoke('compose,master','--review-cuts');
  assert.equal(run.status,0,run.log);
  const pointer=json(join(f.out,'current.json')), manifest=json(pointer.manifest);
  assert.equal(manifest.generationQuality.frameContract.programmeFrames,72);
  assert.equal(manifest.generationQuality.continuity.sheets.length,1);
  assert.equal(manifest.review.items[0].shotCount,2);
  assert.equal(manifest.review.items[0].videoSha256,digest(manifest.deliverable.path));
  assert.equal(manifest.review.items[0].sha256,digest(manifest.review.path));
  assert.deepEqual(before,f.sources.map(digest));
  manifest.generationQuality.frameContract.programmeFrames=73;
  const forged=await inspectGenerationManifest({root:pointer.releaseDir,manifest,bins:{ffmpeg,ffprobe},phase:'external-read'});
  assert.equal(forged.passed,false);
});

test('a requested opening binds a prepaint design, current bytes and the exact frame clock', {timeout:180000},async t=>{
  const f=fixture(t,[1,2]); f.prepare();
  const input=json(f.shots);
  input.metadata.brief.productionRequirements={openWithCover:true};
  write(f.shots,input);
  const before=f.sources.map(digest);
  const run=f.invoke('compose,cover,master','--cover-design','deterministic','--cover-hero','scenery','--theme','文化诗词');
  assert.equal(run.status,0,run.log);
  const pointer=json(join(f.out,'current.json')), manifest=json(pointer.manifest);
  const contract=manifest.generationQuality;
  const find=id=>contract.artifacts.find(row=>row.id===id);
  assert.equal(find('master').sha256,find('cover-intro').sha256);
  assert.equal(find('master').expectedFrames,101);
  assert.equal(manifest.review.items[0].shotCount,3);
  const design=json(join(pointer.releaseDir,contract.processing.find(step=>step.id==='cover').path));
  assert.equal(design.execution.plan.typography.fontId,'noto-serif');
  const copy=design.inputs.find(row=>row.sha256===design.execution.designSha256);
  assert.ok(copy);
  assert.equal(digest(join(pointer.releaseDir,copy.path)),copy.sha256);
  assert.deepEqual(before,f.sources.map(digest));
  contract.requirements.find(row=>row.name==='cover').mode='standalone';
  const forged=await inspectGenerationManifest({root:pointer.releaseDir,manifest,bins:{ffmpeg,ffprobe}});
  assert.equal(forged.passed,false);
  assert.ok(forged.checks.some(row=>row.kind==='processing:cover:design-to-master' && row.ok===false));
});
