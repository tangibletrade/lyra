import { execFile } from "node:child_process";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";

/**
 * ffmpeg / ffprobe wrappers. Always use the static binaries — never assume a
 * system ffmpeg is installed.
 */

export const FFMPEG_PATH: string = (ffmpegStatic as unknown as string) ?? "ffmpeg";
export const FFPROBE_PATH: string =
  (ffprobeStatic as { path?: string })?.path ?? "ffprobe";

const MAX_BUFFER = 64 * 1024 * 1024; // 64MB for stdout capture (waveform PCM)

export interface RunResult {
  stdout: Buffer;
  stderr: string;
}

/** Run ffmpeg with args; captures stdout as a Buffer (for PCM piping). */
export function runFfmpeg(args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      FFMPEG_PATH,
      args,
      { maxBuffer: MAX_BUFFER, encoding: "buffer" },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              `ffmpeg failed: ${err.message}\n${stderr?.toString?.() ?? ""}`,
            ),
          );
          return;
        }
        resolvePromise({
          stdout: stdout as unknown as Buffer,
          stderr: (stderr as unknown as Buffer)?.toString?.() ?? "",
        });
      },
    );
  });
}

export interface ProbeResult {
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio: boolean;
  hasVideo: boolean;
}

/** ffprobe a media file → duration/dimensions/fps/audio presence. */
export function probe(filePath: string): Promise<ProbeResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      FFPROBE_PATH,
      [
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        filePath,
      ],
      { maxBuffer: MAX_BUFFER },
      (err, stdout) => {
        if (err) {
          reject(new Error(`ffprobe failed: ${err.message}`));
          return;
        }
        try {
          const data = JSON.parse(stdout.toString());
          const streams: Array<Record<string, unknown>> = data.streams ?? [];
          const video = streams.find((s) => s.codec_type === "video");
          const audio = streams.find((s) => s.codec_type === "audio");
          const format = data.format ?? {};

          let duration: number | undefined;
          if (format.duration != null) duration = Number(format.duration);
          else if (video?.duration != null) duration = Number(video.duration);
          else if (audio?.duration != null) duration = Number(audio.duration);
          if (duration != null && !Number.isFinite(duration)) duration = undefined;

          let fps: number | undefined;
          const rate = (video?.avg_frame_rate ?? video?.r_frame_rate) as
            | string
            | undefined;
          if (rate && rate.includes("/")) {
            const [n, d] = rate.split("/").map(Number);
            if (n != null && d) fps = n / d;
          } else if (rate) {
            fps = Number(rate);
          }
          if (fps != null && (!Number.isFinite(fps) || fps <= 0)) fps = undefined;

          resolvePromise({
            duration,
            width: video?.width != null ? Number(video.width) : undefined,
            height: video?.height != null ? Number(video.height) : undefined,
            fps,
            hasAudio: audio != null,
            hasVideo: video != null,
          });
        } catch (parseErr) {
          reject(parseErr as Error);
        }
      },
    );
  });
}
