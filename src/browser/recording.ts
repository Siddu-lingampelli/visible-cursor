import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CdpClient } from '../cdp/client.js';
import type { RecordingResult } from '../types.js';

/**
 * Captures live Chrome viewport frames via CDP `Page.startScreencast`
 * (including the injected glowing cursor!) and optionally encodes to `.mp4`/`.webm` via `ffmpeg`.
 */
export class ScreencastRecorder {
  private active = false;
  private sessionId: string | null = null;
  private outputPath = '';
  private framesDir = '';
  private frameCount = 0;
  private startedAt = 0;
  private fps = 12;
  private writingQueue: Promise<void> = Promise.resolve();

  get isRecording(): boolean {
    return this.active;
  }

  async start(
    cdp: CdpClient,
    sessionId: string,
    outputPath: string,
    options: { fps?: number } = {}
  ): Promise<{ outputPath: string; framesDir: string }> {
    if (this.active) {
      throw new Error('A recording is already active. Call record stop first.');
    }

    this.fps = Math.max(2, Math.min(30, options.fps ?? 12));
    this.outputPath = path.resolve(outputPath);
    const isVideoFile = /\.(mp4|webm|gif)$/i.test(this.outputPath);
    this.framesDir = isVideoFile
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-rec-'))
      : this.outputPath;

    fs.mkdirSync(path.dirname(this.outputPath), { recursive: true });
    fs.mkdirSync(this.framesDir, { recursive: true });

    this.active = true;
    this.sessionId = sessionId;
    this.frameCount = 0;
    this.startedAt = Date.now();
    this.writingQueue = Promise.resolve();

    await cdp.send(
      'Page.startScreencast',
      {
        format: 'png',
        everyNthFrame: 1,
      },
      sessionId
    );

    return { outputPath: this.outputPath, framesDir: this.framesDir };
  }

  handleFrame(
    cdp: CdpClient,
    sessionId: string,
    params: { data?: string; sessionId?: number }
  ): void {
    if (!this.active || sessionId !== this.sessionId) return;

    if (typeof params.sessionId === 'number') {
      void cdp
        .send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId)
        .catch(() => {});
    }

    if (!params.data) return;
    const idx = ++this.frameCount;
    const framePath = path.join(
      this.framesDir,
      `frame-${String(idx).padStart(5, '0')}.png`
    );
    const buf = Buffer.from(params.data, 'base64');
    this.writingQueue = this.writingQueue.then(() =>
      fs.promises.writeFile(framePath, buf).catch(() => {})
    );
  }

  async stop(cdp: CdpClient): Promise<RecordingResult> {
    if (!this.active || !this.sessionId) {
      throw new Error('No active recording to stop.');
    }

    const sid = this.sessionId;
    this.active = false;
    await cdp.send('Page.stopScreencast', {}, sid).catch(() => {});
    await this.writingQueue;

    const durationMs = Math.max(100, Date.now() - this.startedAt);
    const effectiveFps = Math.max(2, Math.min(30, Math.round((this.frameCount / durationMs) * 1000) || this.fps));
    const isVideoFile = /\.(mp4|webm|gif)$/i.test(this.outputPath);

    let encodedVideo = false;
    if (isVideoFile && this.frameCount > 0) {
      encodedVideo = await encodeFramesWithFfmpeg(this.framesDir, this.outputPath, effectiveFps);
      if (!encodedVideo) {
        // Fallback: preserve PNG frames alongside intended path if ffmpeg unavailable
        const fallbackDir = `${this.outputPath}.frames`;
        fs.mkdirSync(fallbackDir, { recursive: true });
        for (const f of fs.readdirSync(this.framesDir)) {
          fs.copyFileSync(path.join(this.framesDir, f), path.join(fallbackDir, f));
        }
        this.framesDir = fallbackDir;
      }
    }

    fs.writeFileSync(
      path.join(this.framesDir, 'manifest.json'),
      JSON.stringify(
        {
          frameCount: this.frameCount,
          durationMs,
          fps: effectiveFps,
          outputPath: this.outputPath,
          encodedVideo,
        },
        null,
        2
      ),
      'utf8'
    );

    return {
      outputPath: encodedVideo ? this.outputPath : this.framesDir,
      frameCount: this.frameCount,
      durationMs,
      encodedVideo,
      framesDir: this.framesDir,
    };
  }
}

async function encodeFramesWithFfmpeg(
  framesDir: string,
  outputPath: string,
  fps: number
): Promise<boolean> {
  const inputPattern = path.join(framesDir, 'frame-%05d.png');
  const lower = outputPath.toLowerCase();
  const isWebm = lower.endsWith('.webm');
  const isGif = lower.endsWith('.gif');

  const args = isGif
    ? [
        '-y',
        '-framerate',
        String(fps),
        '-i',
        inputPattern,
        '-vf',
        `fps=${fps},scale=iw:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
        '-loop',
        '0',
        outputPath,
      ]
    : [
        '-y',
        '-framerate',
        String(fps),
        '-i',
        inputPattern,
        '-vf',
        'pad=ceil(iw/2)*2:ceil(ih/2)*2',
        ...(isWebm
          ? ['-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0']
          : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']),
        outputPath,
      ];

  return new Promise<boolean>((resolve) => {
    const proc = spawn('ffmpeg', args, { stdio: 'ignore', windowsHide: true });
    proc.once('error', () => resolve(false));
    proc.once('exit', (code) => resolve(code === 0 && fs.existsSync(outputPath)));
  });
}
