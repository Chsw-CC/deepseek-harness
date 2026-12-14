/**
 * Media subprocess glue shared by `read_video` and `read_audio`: executable
 * resolution through the scrubbed PATH lookup, ffprobe metadata probing, ffmpeg
 * frame extraction over a raw stdout pipe, and the configured audio transcriber.
 * Every subprocess carries the configured timeout, grace, and capture budgets;
 * failures map onto {@link MediaError} codes. @module @deepseek-ai/dsh-tool-fs/src/media
 */

import type { Context } from '@deepseek-ai/cordis'
import { SubprocessError, type SubprocessHandle, type SubprocessOutcome, type SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { MediaError, type MediaErrorCode } from './media-error.ts'

/**
 * The deployment-varying media knobs both read tools share: executable paths or
 * PATH names, frame budgets, the optional transcriber command template, and the
 * subprocess time and capture budgets. All values are resolved once from the
 * plugin `Config`.
 */
export interface MediaToolConfig {
  /** Absolute path or PATH name of the ffmpeg executable. */
  ffmpegPath: string
  /** Absolute path or PATH name of the ffprobe executable. */
  ffprobePath: string
  /** Frames extracted when the call gives neither `frames` nor `timestamps`. */
  videoFrames: number
  /** Largest accepted `frames` value or `timestamps` count. */
  videoMaxFrames: number
  /** Longest edge of an extracted frame image; frames are never upscaled. */
  videoFrameMaxEdge: number
  /** Maximum bytes retained for one extracted frame PNG. */
  videoFrameMaxBytes: number
  /** Absolute path or PATH name of the transcriber; unset means no transcription. */
  audioTranscribeCommand: string | undefined
  /** Transcriber arguments; each `{input}` occurrence is replaced by the audio path. */
  audioTranscribeArgs: readonly string[]
  /** Maximum transcript bytes retained from the transcriber's stdout. */
  audioTranscriptMaxBytes: number
  /** Maximum bytes retained for one ffprobe JSON document. */
  mediaProbeMaxBytes: number
  /** Maximum bytes retained for one media subprocess's stderr. */
  mediaStderrMaxBytes: number
  /** Wall-clock budget for one media subprocess run, in milliseconds. */
  mediaTimeoutMs: number
  /** Time allowed for a media subprocess to exit after termination, in milliseconds. */
  mediaGraceMs: number
}

/** ffprobe facts about one media file, limited to what the read tools consume. */
export interface MediaProbe {
  /** Container duration in seconds; 0 when ffprobe reports none. */
  duration: number
  /** ffprobe format name, e.g. `mov,mp4,m4a,3gp,3g2,mj2`. */
  formatName: string | undefined
  /** First video stream facts, or undefined when the file carries no video stream. */
  video: { codec: string | undefined; width: number; height: number } | undefined
  /** First audio stream facts, or undefined when the file carries no audio stream. */
  audio: { codec: string | undefined; sampleRate: number | undefined; channels: number | undefined } | undefined
}

/** One ffprobe stream record, limited to the fields the read tools consume. */
interface ProbeStream {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  duration?: string
  sample_rate?: string
  channels?: number
}

/** The ffprobe JSON document `probeMedia` parses. */
interface ProbeDocument {
  format?: { duration?: string; format_name?: string }
  streams?: ProbeStream[]
}

/**
 * Timestamps for `count` evenly spaced frames: the midpoint of each of `count`
 * equal slices, so sampling never lands on the first or the end-of-stream frame.
 * Degenerate media without a positive duration yields the single timestamp 0.
 * @param duration - container duration in seconds.
 * @param count - number of frames to sample; positive.
 * @returns `count` non-decreasing timestamps in seconds, or `[0]` for degenerate media.
 */
export function evenFrameTimestamps(duration: number, count: number): number[] {
  if (!Number.isFinite(duration) || duration <= 0) return [0]
  return Array.from({ length: count }, (_unused, index) => duration * (index + 0.5) / count)
}

/**
 * Clamp a requested timestamp into the playable range so `-ss` never seeks to
 * end-of-stream. The upper bound trails the duration by one part per million.
 * @param timestamp - requested timestamp in seconds.
 * @param duration - container duration in seconds.
 * @returns the clamped timestamp in seconds.
 */
export function clampFrameTimestamp(timestamp: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, timestamp)
  return Math.min(Math.max(0, timestamp), duration * (1 - 1e-6))
}

/**
 * Resolve a media executable through the subprocess service's scrubbed PATH
 * lookup. A configured absolute path is verified as-is; a bare name is looked up.
 * @param ctx - the registration scope holding the `subprocess` service.
 * @param command - configured absolute path or PATH name.
 * @param role - model-facing tool role name used in the refusal, e.g. `ffmpeg`.
 * @param signal - cooperative cancellation.
 * @returns the canonical executable path.
 * @throws {@link MediaError} `MEDIA_TOOL_MISSING` when no such executable exists.
 */
export async function resolveMediaExecutable(
  ctx: Context,
  command: string,
  role: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    return await ctx.subprocess.resolveExecutable(command, undefined, signal)
  } catch (error: unknown) {
    throw toolMissing(error, role, command)
  }
}

/**
 * Probe one media file with ffprobe and parse its JSON document.
 * @param ctx - the registration scope holding the `subprocess` service.
 * @param config - resolved media knobs.
 * @param probeExecutable - canonical ffprobe path from {@link resolveMediaExecutable}.
 * @param processPath - filesystem execution-world path of the media file.
 * @param displayPath - model-facing path used in refusals.
 * @param unsupportedCode - `VIDEO_UNSUPPORTED_FORMAT` or `AUDIO_UNSUPPORTED_FORMAT`.
 * @param signal - cooperative cancellation.
 * @returns the parsed {@link MediaProbe} facts.
 * @throws {@link MediaError} `MEDIA_TIMEOUT` on timeout, `unsupportedCode` when
 *   ffprobe rejects the file or its output cannot be parsed.
 */
export async function probeMedia(
  ctx: Context,
  config: MediaToolConfig,
  probeExecutable: string,
  processPath: string,
  displayPath: string,
  unsupportedCode: Extract<MediaErrorCode, 'VIDEO_UNSUPPORTED_FORMAT' | 'AUDIO_UNSUPPORTED_FORMAT'>,
  signal: AbortSignal,
): Promise<MediaProbe> {
  const run = await runMedia(ctx, config, {
    argv: [probeExecutable, '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', processPath],
    stdoutMaxBytes: config.mediaProbeMaxBytes,
    displayPath,
    role: 'ffprobe',
    failureCode: unsupportedCode,
  }, signal)
  if (run.outcome.exitCode !== 0) {
    throw new MediaError(
      `cannot read "${displayPath}": ffprobe cannot decode it as media (${stderrSummary(run.stderr)}); ` + unsupportedHint(unsupportedCode),
      unsupportedCode,
    )
  }
  let document: ProbeDocument
  try {
    document = JSON.parse(run.stdout) as ProbeDocument
  } catch (error: unknown) {
    throw new MediaError(
      `cannot read "${displayPath}": ffprobe produced unparseable metadata; the file may be corrupt`,
      unsupportedCode,
      { cause: error },
    )
  }
  const streams = document.streams ?? []
  const video = streams.find(stream => stream.codec_type === 'video')
  const audio = streams.find(stream => stream.codec_type === 'audio')
  // `Number.parseFloat` returns NaN rather than a nullish value, so `??` cannot
  // chain the fallbacks: pick the first finite candidate explicitly.
  const parsed = [document.format?.duration, video?.duration, audio?.duration]
    .map(candidate => Number.parseFloat(candidate ?? ''))
    .find(value => Number.isFinite(value))
  return {
    duration: parsed === undefined ? 0 : Math.max(0, parsed),
    formatName: document.format?.format_name,
    video: video === undefined
      ? undefined
      : { codec: video.codec_name, width: video.width ?? 0, height: video.height ?? 0 },
    audio: audio === undefined
      ? undefined
      : {
        codec: audio.codec_name,
        sampleRate: Number.parseInt(audio.sample_rate ?? '', 10) || undefined,
        channels: audio.channels,
      },
  }
}

/**
 * Extract one PNG frame at the given timestamp with ffmpeg. The frame travels
 * over a raw stdout pipe, never a text capture, because PNG is binary.
 * @param ctx - the registration scope holding the `subprocess` service.
 * @param config - resolved media knobs.
 * @param ffmpegExecutable - canonical ffmpeg path from {@link resolveMediaExecutable}.
 * @param processPath - filesystem execution-world path of the video file.
 * @param displayPath - model-facing path used in refusals.
 * @param timestamp - frame timestamp in seconds.
 * @param signal - cooperative cancellation.
 * @returns the PNG bytes, at most `videoFrameMaxBytes`.
 * @throws {@link MediaError} `MEDIA_TIMEOUT` on timeout or `VIDEO_EXTRACT_FAILED`
 *   when ffmpeg fails or the frame exceeds the byte budget.
 */
export async function extractFramePng(
  ctx: Context,
  config: MediaToolConfig,
  ffmpegExecutable: string,
  processPath: string,
  displayPath: string,
  timestamp: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const edge = config.videoFrameMaxEdge
  // Bounding box inside the source dimensions plus `decrease` preserves the
  // aspect ratio and never upscales: the longest output edge stays <= edge.
  const scale = `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`
  const deadline = mediaDeadline(config.mediaTimeoutMs, signal)
  let handle: SubprocessHandle
  try {
    handle = ctx.subprocess.spawn({
      argv: [
        ffmpegExecutable, '-v', 'error', '-nostdin', '-ss', formatTimestamp(timestamp), '-i', processPath,
        '-frames:v', '1', '-vf', scale, '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
      ],
      cwd: process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: { maxBytes: config.mediaStderrMaxBytes },
      },
      graceMs: config.mediaGraceMs,
      signal: deadline.signal,
    } satisfies SubprocessSpawnSpec)
  } catch (error: unknown) {
    deadline.dispose()
    throw spawnFailure(error, 'ffmpeg', displayPath, 'VIDEO_EXTRACT_FAILED')
  }
  const chunks: Buffer[] = []
  let bytes = 0
  let oversize = false
  try {
    if (handle.stdout === undefined) throw new MediaError('internal: ffmpeg stdout was not piped', 'VIDEO_EXTRACT_FAILED')
    const source: AsyncIterable<Uint8Array> = handle.stdout
    for await (const chunk of source) {
      const buffer = Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > config.videoFrameMaxBytes) {
        oversize = true
        handle.terminate()
        break
      }
      chunks.push(buffer)
    }
  } catch (error: unknown) {
    if (error instanceof MediaError) throw error
    throw spawnFailure(error, 'ffmpeg', displayPath, 'VIDEO_EXTRACT_FAILED')
  } finally {
    deadline.dispose()
  }
  const outcome = await settle(handle.done, 'ffmpeg', displayPath, 'VIDEO_EXTRACT_FAILED')
  if (deadline.timedOut) {
    throw new MediaError(
      `cannot read "${displayPath}": ffmpeg exceeded this deployment's ${config.mediaTimeoutMs} ms media timeout extracting the frame at ${formatTimestamp(timestamp)} s; use a shorter video or ask the operator to raise the timeout`,
      'MEDIA_TIMEOUT',
    )
  }
  if (oversize) {
    throw new MediaError(
      `cannot read "${displayPath}": the frame at ${formatTimestamp(timestamp)} s exceeds this deployment's ${config.videoFrameMaxBytes}-byte frame limit; ask the operator to raise the limit`,
      'VIDEO_EXTRACT_FAILED',
    )
  }
  if (outcome.exitCode !== 0 || chunks.length === 0) {
    throw new MediaError(
      `cannot read "${displayPath}": ffmpeg failed to extract the frame at ${formatTimestamp(timestamp)} s (${stderrTail(handle)}); the video may be corrupt or the timestamp outside its range`,
      'VIDEO_EXTRACT_FAILED',
    )
  }
  return Buffer.concat(chunks)
}

/**
 * Run the configured transcriber on one audio file and return its stdout as the
 * transcript. Each `{input}` occurrence in the argument template becomes the
 * filesystem execution-world audio path.
 * @param ctx - the registration scope holding the `subprocess` service.
 * @param config - resolved media knobs; `audioTranscribeCommand` is set.
 * @param transcriberExecutable - canonical transcriber path from {@link resolveMediaExecutable}.
 * @param processPath - filesystem execution-world path of the audio file.
 * @param displayPath - model-facing path used in refusals.
 * @param signal - cooperative cancellation.
 * @returns the transcript text; `lossy` marks a transcript cut to `audioTranscriptMaxBytes`.
 * @throws {@link MediaError} `MEDIA_TIMEOUT` on timeout or `AUDIO_TRANSCRIBE_FAILED`
 *   when the transcriber exits non-zero.
 */
export async function transcribeAudio(
  ctx: Context,
  config: MediaToolConfig,
  transcriberExecutable: string,
  processPath: string,
  displayPath: string,
  signal: AbortSignal,
): Promise<{ text: string; lossy: boolean }> {
  const argv = config.audioTranscribeArgs.map(part => part.replaceAll('{input}', processPath))
  const run = await runMedia(ctx, config, {
    argv: [transcriberExecutable, ...argv],
    stdoutMaxBytes: config.audioTranscriptMaxBytes,
    displayPath,
    role: 'audio transcriber',
    failureCode: 'AUDIO_TRANSCRIBE_FAILED',
  }, signal)
  if (run.outcome.exitCode !== 0) {
    throw new MediaError(
      `cannot read "${displayPath}": this deployment's audio transcriber exited with code ${run.outcome.exitCode} (${stderrSummary(run.stderr)}); check the deployment's transcription setup`,
      'AUDIO_TRANSCRIBE_FAILED',
    )
  }
  return { text: run.stdout, lossy: run.stdoutLossy }
}

/** One settled media run: exit facts plus both collected text streams. */
interface MediaRun {
  outcome: SubprocessOutcome
  stdout: string
  stdoutLossy: boolean
  stderr: string
}

/** Parameters for one collected media run. */
interface MediaRunSpec {
  argv: readonly string[]
  stdoutMaxBytes: number
  displayPath: string
  role: string
  failureCode: MediaErrorCode
}

/** Spawn one media subprocess under the configured timeout and collect its text streams. */
async function runMedia(ctx: Context, config: MediaToolConfig, spec: MediaRunSpec, signal: AbortSignal): Promise<MediaRun> {
  const deadline = mediaDeadline(config.mediaTimeoutMs, signal)
  let handle: SubprocessHandle
  try {
    handle = ctx.subprocess.spawn({
      argv: spec.argv,
      cwd: process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: spec.stdoutMaxBytes },
        stderr: { maxBytes: config.mediaStderrMaxBytes },
      },
      graceMs: config.mediaGraceMs,
      signal: deadline.signal,
    } satisfies SubprocessSpawnSpec)
  } catch (error: unknown) {
    deadline.dispose()
    throw spawnFailure(error, spec.role, spec.displayPath, spec.failureCode)
  }
  let outcome: SubprocessOutcome
  try {
    outcome = await settle(handle.done, spec.role, spec.displayPath, spec.failureCode)
  } finally {
    deadline.dispose()
  }
  if (deadline.timedOut) {
    throw new MediaError(
      `cannot read "${spec.displayPath}": ${spec.role} exceeded this deployment's ${config.mediaTimeoutMs} ms media timeout; use a smaller input or ask the operator to raise the timeout`,
      'MEDIA_TIMEOUT',
    )
  }
  const stdout = handle.collected.stdout?.readFrom(0)
  const stderr = handle.collected.stderr?.readFrom(0)
  return {
    outcome,
    stdout: stdout?.text ?? '',
    stdoutLossy: stdout?.lossy ?? false,
    stderr: stderr?.text ?? '',
  }
}

/** A wall-clock deadline composed with the caller's cooperative signal. */
interface MediaDeadline {
  /** Signal passed to the subprocess; aborts on caller cancellation or timeout. */
  signal: AbortSignal
  /** True once the timeout fired, so the caller can name it in the refusal. */
  readonly timedOut: boolean
  /** Release the timer and the caller-signal listener. */
  dispose(): void
}

/** Compose the configured timeout with the caller's signal; the caller must `dispose()`. */
function mediaDeadline(timeoutMs: number, signal: AbortSignal): MediaDeadline {
  const controller = new AbortController()
  const state = { timedOut: false }
  const onAbort = (): void => {
    controller.abort(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    state.timedOut = true
    controller.abort(new MediaError('media subprocess timed out', 'MEDIA_TIMEOUT'))
  }, timeoutMs)
  return {
    signal: controller.signal,
    get timedOut() {
      return state.timedOut
    },
    dispose() {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    },
  }
}

/** Await a handle's exit facts, mapping provider failures onto the run's failure code. */
async function settle(
  done: Promise<SubprocessOutcome>,
  role: string,
  displayPath: string,
  failureCode: MediaErrorCode,
): Promise<SubprocessOutcome> {
  try {
    return await done
  } catch (error: unknown) {
    throw spawnFailure(error, role, displayPath, failureCode)
  }
}

/** Map one spawn or exit failure onto the role's missing-tool, timeout, or failure code. */
function spawnFailure(error: unknown, role: string, displayPath: string, failureCode: MediaErrorCode): MediaError {
  if (isMissingExecutable(error)) return toolMissing(error, role, role)
  return new MediaError(
    `cannot read "${displayPath}": ${role} failed to run (${errorSummary(error)}); check the media tool installation`,
    failureCode,
    { cause: error },
  )
}

/** Build the missing-tool refusal for a failed resolution or spawn. */
function toolMissing(error: unknown, role: string, command: string): MediaError {
  return new MediaError(
    `cannot read media: this deployment's ${role} executable "${command}" was not found; install ${role} or ask the operator to point the deployment at it`,
    'MEDIA_TOOL_MISSING',
    { cause: error },
  )
}

/** Whether a subprocess failure means the executable does not exist. */
function isMissingExecutable(error: unknown): boolean {
  return error instanceof SubprocessError
    && (error.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND' || error.code === 'SUBPROCESS_SPAWN_NOT_FOUND')
}

/** A one-line tail of a captured stderr stream for inclusion in a refusal. */
function stderrTail(handle: { collected: { stderr?: { readFrom(fromByte: number): { text: string } } } }): string {
  return stderrSummary(handle.collected.stderr?.readFrom(0).text ?? '')
}

/** The first trimmed line of one text blob; empty when the text carries none. */
function firstLine(text: string): string {
  const end = text.indexOf('\n')
  return (end === -1 ? text : text.slice(0, end)).trim()
}

/** Compress captured stderr to one bounded line, or a placeholder when empty. */
function stderrSummary(stderr: string): string {
  const line = firstLine(stderr)
  return line.length === 0 ? 'no diagnostics' : line.slice(0, 200)
}

/** A one-line summary of an arbitrary failure for inclusion in a refusal. */
function errorSummary(error: unknown): string {
  return error instanceof Error ? firstLine(error.message).slice(0, 200) : 'unknown error'
}

/** The safe-next-step hint appended to unsupported-format refusals. */
function unsupportedHint(unsupportedCode: MediaErrorCode): string {
  return unsupportedCode === 'VIDEO_UNSUPPORTED_FORMAT'
    ? ' read_video accepts video containers ffprobe can decode, e.g. MP4/MOV/WebM/MKV'
    : ' read_audio accepts audio containers ffprobe can decode, e.g. MP3/WAV/M4A/OGG/FLAC'
}

/** Format a timestamp for ffmpeg arguments and refusal text. */
function formatTimestamp(timestamp: number): string {
  return timestamp.toFixed(3)
}
