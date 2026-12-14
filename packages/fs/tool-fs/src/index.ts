/**
 * Model-facing read, read_image, read_video, read_audio, write, edit, and apply_patch tools over `ctx.fs`. This package owns schemas,
 * validation, read windows, formatting, and observation events, never a concrete provider. An optional
 * event policy supplies mutation guards; without one the tools use unconditional provider calls.
 * A call bound to a non-local execution host uses that host's files through the optional
 * `ctx.execHosts` service instead of `ctx.fs` (`ExecHostFiles` from `@deepseek-ai/dsh-fs-exec-host`).
 * @module @deepseek-ai/dsh-tool-fs
 */

import type {} from '@deepseek-ai/dsh-working-directory'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-user-approval'
import { applyReadTool, READ_LIMIT, STREAM_MIN_SIZE } from './read.ts'
import { applyWriteTool } from './write.ts'
import { applyApplyPatchTool } from './apply-patch.ts'
import { applyEditTool } from './edit.ts'
import { applyReadImageTool } from './read-image.ts'
import { applyReadVideoTool } from './read-video.ts'
import { applyReadAudioTool } from './read-audio.ts'
import type { MediaToolConfig } from './media.ts'
import { READ_MAX_BYTES, READ_MAX_LINE_LENGTH } from './read-render.ts'
import { FsSandboxController } from './sandbox.ts'
import { CallFileSelection } from './exec-host.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-fs'

/** Services required by the filesystem tool suite. */
export const inject = ['tools', 'fs', 'systemPrompt', 'workingDirectory']

/** Plugin config (all optional — `Config` supplies the defaults). */
export interface Config {
  /** Register `read` and its guidance. Defaults to true. */
  read?: boolean
  /** Register `read_image` while an attachment store is mounted. Defaults to true. */
  readImage?: boolean
  /** Register `write` and its guidance. Defaults to true. */
  write?: boolean
  /** Register `edit` and its guidance. Defaults to true. */
  edit?: boolean
  /** Register `apply_patch` and its guidance. Defaults to the resolved `edit` value. */
  applyPatch?: boolean
  /** Default and maximum number of lines returned by one `read` call. */
  readLimit?: number
  /** Maximum characters returned for a single line before truncation. */
  readMaxLineLength?: number
  /** Maximum bytes returned for the selected lines of one `read` call. */
  readMaxBytes?: number
  /** Files at or above this size stream instead of loading whole into memory. */
  readStreamMinSize?: number
  /** Register `read_video` while an attachment store and a subprocess runtime are mounted. Defaults to true. */
  readVideo?: boolean
  /** Register `read_audio` while a subprocess runtime is mounted. Defaults to true. */
  readAudio?: boolean
  /** Absolute path or PATH name of the ffmpeg executable used for frame extraction. Defaults to `ffmpeg`. */
  ffmpegPath?: string
  /** Absolute path or PATH name of the ffprobe executable used for media probing. Defaults to `ffprobe`. */
  ffprobePath?: string
  /** Frames `read_video` extracts when the call gives neither `frames` nor `timestamps`. Defaults to 3. */
  videoFrames?: number
  /** Largest accepted `frames` value or `timestamps` count. Defaults to 8. */
  videoMaxFrames?: number
  /** Longest edge of an extracted frame image; frames are never upscaled. Defaults to 768. */
  videoFrameMaxEdge?: number
  /** Maximum bytes retained for one extracted frame PNG. Defaults to 4 MiB. */
  videoFrameMaxBytes?: number
  /** Absolute path or PATH name of the audio transcriber; unset returns metadata only. */
  audioTranscribeCommand?: string
  /** Transcriber arguments; each `{input}` occurrence is replaced by the audio path. Defaults to `['{input}']`. */
  audioTranscribeArgs?: string[]
  /** Maximum transcript bytes retained from the transcriber's stdout. Defaults to 256 KiB. */
  audioTranscriptMaxBytes?: number
  /** Maximum bytes retained for one ffprobe JSON document. Defaults to 1 MiB. */
  mediaProbeMaxBytes?: number
  /** Maximum bytes retained for one media subprocess's stderr. Defaults to 64 KiB. */
  mediaStderrMaxBytes?: number
  /** Wall-clock budget for one media subprocess run, in milliseconds. Defaults to 60000. */
  mediaTimeoutMs?: number
  /** Time allowed for a media subprocess to exit after termination, in milliseconds. Defaults to 3000. */
  mediaGraceMs?: number
}

export const Config: z<Config> = z.object({
  read: z.boolean().default(true),
  readImage: z.boolean().default(true),
  write: z.boolean().default(true),
  edit: z.boolean().default(true),
  applyPatch: z.boolean(),
  readLimit: z.number().default(READ_LIMIT),
  readMaxLineLength: z.number().default(READ_MAX_LINE_LENGTH),
  readMaxBytes: z.number().default(READ_MAX_BYTES),
  readStreamMinSize: z.number().default(STREAM_MIN_SIZE),
  readVideo: z.boolean().default(true),
  readAudio: z.boolean().default(true),
  ffmpegPath: z.string().default('ffmpeg'),
  ffprobePath: z.string().default('ffprobe'),
  videoFrames: z.number().default(3),
  videoMaxFrames: z.number().default(8),
  videoFrameMaxEdge: z.number().default(768),
  videoFrameMaxBytes: z.number().default(4194304),
  audioTranscribeCommand: z.string(),
  audioTranscribeArgs: z.array(z.string()).default(['{input}']),
  audioTranscriptMaxBytes: z.number().default(262144),
  mediaProbeMaxBytes: z.number().default(1048576),
  mediaStderrMaxBytes: z.number().default(65536),
  mediaTimeoutMs: z.number().default(60000),
  mediaGraceMs: z.number().default(3000),
})

/** Configuration after schemastery applied its defaults; `applyPatch` stays unset until {@link resolveConfig}. */
type ParsedConfig = Required<Omit<Config, 'applyPatch' | 'audioTranscribeCommand'>> & Pick<Config, 'applyPatch' | 'audioTranscribeCommand'>

/** Configuration with every switch decided. */
type ResolvedConfig = Required<Omit<Config, 'audioTranscribeCommand'>> & { audioTranscribeCommand: string | undefined }

/** Decide `applyPatch` from `edit` when the composition leaves it unset. */
function resolveConfig(config: ParsedConfig): ResolvedConfig {
  return { ...config, applyPatch: config.applyPatch ?? config.edit, audioTranscribeCommand: config.audioTranscribeCommand }
}

/** Every read cap counts lines/chars/bytes — a positive integer, or windowing arithmetic misbehaves silently. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-fs: ${name} must be a positive integer`)
  }
}

/** Media executable settings name a concrete program; an empty value would only fail confusingly at first use. */
function assertNonEmptyString(name: string, value: string): void {
  if (value.trim().length === 0) {
    throw new Error(`tool-fs: ${name} must be a non-empty string`)
  }
}

/** Register the selected filesystem tools; `read_image` additionally requires a mounted attachment store. */
export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = resolveConfig(config as ParsedConfig)
  assertPositiveInteger('readLimit', resolved.readLimit)
  assertPositiveInteger('readMaxLineLength', resolved.readMaxLineLength)
  assertPositiveInteger('readMaxBytes', resolved.readMaxBytes)
  assertPositiveInteger('readStreamMinSize', resolved.readStreamMinSize)
  assertPositiveInteger('videoFrames', resolved.videoFrames)
  assertPositiveInteger('videoMaxFrames', resolved.videoMaxFrames)
  assertPositiveInteger('videoFrameMaxEdge', resolved.videoFrameMaxEdge)
  assertPositiveInteger('videoFrameMaxBytes', resolved.videoFrameMaxBytes)
  assertPositiveInteger('audioTranscriptMaxBytes', resolved.audioTranscriptMaxBytes)
  assertPositiveInteger('mediaProbeMaxBytes', resolved.mediaProbeMaxBytes)
  assertPositiveInteger('mediaStderrMaxBytes', resolved.mediaStderrMaxBytes)
  assertPositiveInteger('mediaTimeoutMs', resolved.mediaTimeoutMs)
  assertPositiveInteger('mediaGraceMs', resolved.mediaGraceMs)
  assertNonEmptyString('ffmpegPath', resolved.ffmpegPath)
  assertNonEmptyString('ffprobePath', resolved.ffprobePath)
  if (resolved.audioTranscribeCommand !== undefined) {
    assertNonEmptyString('audioTranscribeCommand', resolved.audioTranscribeCommand)
    if (resolved.audioTranscribeArgs.length < 1) {
      throw new Error('tool-fs: audioTranscribeArgs must not be empty when audioTranscribeCommand is set')
    }
  }
  const selection = new CallFileSelection(ctx)
  if (resolved.read) {
    applyReadTool(ctx, {
      limit: resolved.readLimit,
      maxLineLength: resolved.readMaxLineLength,
      maxBytes: resolved.readMaxBytes,
      streamMinSize: resolved.readStreamMinSize,
    }, selection)
  }
  // read_image is composition-conditional: without a mounted attachment store
  // the deployment cannot durably commit image bytes, so the tool never
  // registers; the execute body keeps a defensive re-check for direct callers.
  if (resolved.readImage) {
    ctx.inject(['attachments'], (imageCtx) => {
      applyReadImageTool(imageCtx, selection)
    })
  }
  // read_video is composition-conditional twice over: its frames ride the image
  // channel (durable attachment store) and extraction needs a media subprocess
  // runtime; read_audio returns text and needs the subprocess runtime only.
  const mediaConfig: MediaToolConfig = {
    ffmpegPath: resolved.ffmpegPath,
    ffprobePath: resolved.ffprobePath,
    videoFrames: resolved.videoFrames,
    videoMaxFrames: resolved.videoMaxFrames,
    videoFrameMaxEdge: resolved.videoFrameMaxEdge,
    videoFrameMaxBytes: resolved.videoFrameMaxBytes,
    audioTranscribeCommand: resolved.audioTranscribeCommand,
    audioTranscribeArgs: resolved.audioTranscribeArgs,
    audioTranscriptMaxBytes: resolved.audioTranscriptMaxBytes,
    mediaProbeMaxBytes: resolved.mediaProbeMaxBytes,
    mediaStderrMaxBytes: resolved.mediaStderrMaxBytes,
    mediaTimeoutMs: resolved.mediaTimeoutMs,
    mediaGraceMs: resolved.mediaGraceMs,
  }
  if (resolved.readVideo) {
    ctx.inject(['attachments', 'subprocess'], (videoCtx) => {
      applyReadVideoTool(videoCtx, selection, mediaConfig)
    })
  }
  if (resolved.readAudio) {
    ctx.inject(['subprocess'], (audioCtx) => {
      applyReadAudioTool(audioCtx, selection, mediaConfig)
    })
  }
  // One escalation API shared by the mutating tools: advertisement gating,
  // per-call policy resolution, and denial-marker mapping, all keyed off whether
  // the mounted ctx.fs confines (ctx.fs.sandboxMode).
  if (resolved.write || resolved.edit || resolved.applyPatch) {
    const sandbox = new FsSandboxController(ctx, selection)
    if (resolved.write) applyWriteTool(ctx, sandbox, resolved.edit, selection)
    if (resolved.edit) applyEditTool(ctx, sandbox, selection)
    if (resolved.applyPatch) applyApplyPatchTool(ctx, sandbox, selection)
  }
}
