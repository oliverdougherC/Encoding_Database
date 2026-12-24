import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runNativeProcess } from '../dist/v7/nativeProcess.js';
import { probeMedia } from '../dist/v7/artifacts.js';

test('media tools reject nested local playlists and network inputs while accepting ordinary local video', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-boundaries-'));
  try {
    const video = path.join(root, 'video.mp4');
    await runNativeProcess('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=1', '-frames:v', '1', '-c:v', 'libx264', video]);
    const playlist = path.join(root, 'untrusted.mp4');
    await writeFile(playlist, "ffconcat version 1.0\nfile 'video.mp4'\nfile 'video.mp4'\n");
    const probeArgs = file => ['-v', 'error', '-show_streams', '-of', 'json', file];
    assert.equal(JSON.parse((await runNativeProcess('ffprobe', probeArgs(video))).stdout).streams[0].codec_name, 'h264');
    await assert.rejects(runNativeProcess('ffprobe', probeArgs(playlist)), /whitelist/i);
    await assert.rejects(runNativeProcess('ffmpeg', ['-v', 'error', '-i', playlist, '-f', 'null', '-']), /whitelist/i);
    await assert.rejects(runNativeProcess('ffprobe', probeArgs('http://127.0.0.1:1/video.mp4')), /whitelist/i);
    await assert.rejects(runNativeProcess('ffmpeg', ['-v', 'error', '-i', 'http://127.0.0.1:1/video.mp4', '-f', 'null', '-']), /whitelist/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('allowed containers cannot select unrelated image decoders before validation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-decoder-boundaries-'));
  try {
    const video = path.join(root, 'image-in-video.mov');
    await runNativeProcess('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=1', '-frames:v', '1', '-c:v', 'jpeg2000', video]);
    await assert.rejects(probeMedia(video), /whitelist/i);
    await assert.rejects(runNativeProcess('ffmpeg', ['-v', 'error', '-i', video, '-f', 'null', '-']), /whitelist/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('decoder admission preserves benchmark families, MPEG4 packet compatibility and FFV1 references', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-supported-decoders-'));
  try {
    const codecs = [
      ['h264', 'mp4', ['-c:v', 'libx264']],
      ['hevc', 'mp4', ['-c:v', 'libx265', '-x265-params', 'pools=none:frame-threads=1:log-level=error']],
      ['av1', 'mkv', ['-c:v', 'libaom-av1', '-cpu-used', '8', '-threads', '1']],
      ['vp9', 'webm', ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8']],
      ['mpeg4', 'mkv', ['-c:v', 'mpeg4', '-q:v', '5']],
      ['ffv1', 'mkv', ['-c:v', 'ffv1']],
    ];
    for (const [codec, extension, options] of codecs) {
      const file = path.join(root, `${codec}.${extension}`);
      await runNativeProcess('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=1', '-frames:v', '1', ...options, file]);
      const probe = await probeMedia(file);
      assert.equal(probe.streams[0].codec_name, codec);
      assert.equal(probe.frames.length, 1, codec);
      await runNativeProcess('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('probing rejects oversized decoded frames before media contract validation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-dimension-boundaries-'));
  try {
    const video = path.join(root, 'oversized.mp4');
    // Fixture encoding uses generated frames; the input decoder cap is tested
    // when the resulting compressed file is opened again for probing.
    await runNativeProcess('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=1', '-frames:v', '1', '-c:v', 'libx264', '-preset', 'ultrafast', video]);
    await assert.rejects(probeMedia(video), /max_pixels|picture size|exceeds|dimensions/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});
