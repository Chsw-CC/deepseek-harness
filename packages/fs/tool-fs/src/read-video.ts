/**
 * The `read_video` tool: probe one video file with ffprobe and extract
 * timestamped frames through ffmpeg as attachment-backed images. Frames ride the
 * image channel, so the calling route must declare image input. @module @deepseek-ai/dsh-tool-fs/src/read-video
 */

import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView } from '@deepseek-ai/dsh-tools'
import { ImageInputError } from './image-error.ts'
import { MediaError } from './media-error.ts'
import { clampFrameTimestamp, evenFrameTimestamps, extractFramePng, probeMedia, resolveMediaExecutable } from './media.ts'
import type { MediaToolConfig } from './media.ts'
import { assertImageCapableRoute, imageRefFromValue, saveFailure } from './read-image.ts'
import { resolveRegularReadTarget } from './read-target.ts'
import type { CallFileSelection } from './exec-host.ts'

/** One extracted frame: the stored image facts plus the timestamp it was taken at. */
export interface VideoFrameValue {
  attachmentId: string
  /** Frames are always extracted as PNG. */
  mediaType: 'image/png'
  bytes: number
  width: number
  height: number
  /** Frame timestamp in seconds. */
  timestamp: number
  name?: string
  /** Orientation-applied file dimensions before storage reduced them. */
  originalDimensions?: {
    width: number
    height: number
  }
}

/** Facts about one video read that the model-facing envelope and image blocks carry. */
export interface VideoReadValue {
  /** Canonical absolute path in the filesystem execution world. */
  path: string
  video: {
    /** Container duration in seconds. */
    duration: number
    /** Container format name reported by the prober. */
    formatName?: string
    /** Video codec name. */
    codec?: string
    /** Video stream width in pixels. */
    width: number
    /** Video stream height in pixels. */
    height: number
    /** Extracted frames in timestamp order. */
    frames: VideoFrameValue[]
  }
}

const FRAME_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true, description: 'Durable attachment reference of the frame image.' },
    mediaType: { type: 'string', required: true, enum: ['image/png'], description: 'Frame image media type.' },
    bytes: { type: 'integer', required: true, description: 'Frame image size in bytes.' },
    width: { type: 'integer', required: true, description: 'Frame image width in pixels.' },
    height: { type: 'integer', required: true, description: 'Frame image height in pixels.' },
    timestamp: { type: 'number', required: true, description: 'Frame timestamp in seconds.' },
    name: { type: 'string', description: 'Frame file name hint.' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      description: 'Orientation-applied file dimensions before storage reduced them.',
      properties: {
        width: { type: 'integer', required: true, description: 'Original frame width in pixels.' },
        height: { type: 'integer', required: true, description: 'Original frame height in pixels.' },
      },
    },
  },
} as const

const VIDEO_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true, description: 'Canonical absolute path in the filesystem execution world.' },
    video: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        duration: { type: 'number', required: true, description: 'Container duration in seconds.' },
        formatName: { type: 'string', description: 'Container format name reported by the prober.' },
        codec: { type: 'string', description: 'Video codec name.' },
        width: { type: 'integer', required: true, description: 'Video stream width in pixels.' },
        height: { type: 'integer', required: true, description: 'Video stream height in pixels.' },
        frames: { type: 'array', required: true, items: FRAME_VALUE_SCHEMA, description: 'Extracted frames in timestamp order.' },
      },
    },
  },
} as const

/**
 * Format one video read as the model-facing envelope beside its frame images.
 * @param value - the video-read outcome.
 * @returns the model-facing envelope; each frame rides an adjacent image block.
 */
export function formatVideoReadOutput(value: VideoReadValue): string {
  const { video } = value
  const timestamps = video.frames.map(frame => `${frame.timestamp.toFixed(3)} s`).join(', ')
  const codec = video.codec === undefined ? '' : `, ${video.codec}`
  return `<path>${value.path}</path>
<type>video</type>
<content>
video, ${video.duration.toFixed(3)} s, ${video.width}x${video.height} px${codec}; ${video.frames.length} frame(s) attached at ${timestamps}
</content>`
}

/**
 * Project one structured video read into its model-facing envelope and frame images.
 * @param value - the video-read outcome.
 * @returns the content blocks used by native and nested dispatches.
 */
export function videoReadContent(value: VideoReadValue): ContentBlock[] {
  return [
    { type: 'text', text: formatVideoReadOutput(value) },
    ...value.video.frames.map((frame): ContentBlock => ({ type: 'image', attachment: imageRefFromValue(frame) })),
  ]
}

/**
 * Register the `read_video` tool into the given context. The composing plugin
 * owns the attachments and subprocess gate: `src/index.ts` calls this inside
 * `ctx.inject(['attachments', 'subprocess'], …)` so the tool exists only while a
 * durable image store and a media subprocess runtime are mounted. Execution
 * still re-checks `ctx.get('attachments')` for direct callers and gates on the
 * calling route's declared image input, because each frame is a model-visible image.
 * @param ctx - the registration scope; execution uses the `attachments`,
 *   `subprocess`, and optional `llm` services.
 * @param selection - the plugin's selection of each call's files.
 * @param config - resolved media knobs shared with `read_audio`.
 */
export function applyReadVideoTool(ctx: Context, selection: CallFileSelection, config: MediaToolConfig): void {
  ctx.tools.register(defineTool({
    name: 'read_video',
    description: 'Read a video file and return its metadata plus evenly spaced frames as images, so you can see what the video shows. '
      + 'Frames are downscaled automatically; do not install video libraries or extract frames manually.',
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the video file, resolved by the filesystem backend.' },
      frames: { type: 'number', description: 'How many frames to extract, spread evenly across the video. Ignored when timestamps is given.' },
      timestamps: { type: 'array', items: { type: 'number' }, description: 'Frame timestamps in seconds, one frame per entry in the given order. Overrides frames.' },
    },
    output: {
      schema: VIDEO_VALUE_SCHEMA,
      render: (_args, value) => videoReadContent(value),
      presentationMeta: (_args, value) => ({ path: value.path }),
    },
    // Probing and frame extraction are read-only and content-addressed
    // attachment writes are idempotent, so concurrent reads of the same file
    // cannot conflict.
    isConcurrencySafe: () => true,
    host: 'bound',
    async execute(args, exec) {
      const issues: string[] = []
      if (args.file_path.trim().length === 0) issues.push('file_path must be a non-empty string')
      if (args.frames !== undefined && (!Number.isInteger(args.frames) || args.frames < 1 || args.frames > config.videoMaxFrames)) {
        issues.push(`frames must be an integer between 1 and ${config.videoMaxFrames}`)
      }
      if (args.timestamps !== undefined) {
        if (args.timestamps.length < 1 || args.timestamps.length > config.videoMaxFrames) {
          issues.push(`timestamps must contain between 1 and ${config.videoMaxFrames} entries`)
        } else if (args.timestamps.some(timestamp => timestamp < 0)) {
          issues.push('timestamps must contain non-negative finite seconds')
        }
      }
      if (issues.length > 0) throw new ToolArgsError(issues)

      // Every pre-read gate runs before any filesystem I/O so a refusal never
      // leaks partial reads or attachment writes.
      await assertImageCapableRoute(ctx, exec, args.file_path)
      const attachments = ctx.get('attachments')
      if (attachments === undefined) {
        throw new ToolContextUnavailableError(`cannot read "${args.file_path}" as video frames: no attachment store is mounted`)
      }
      if (!attachments.imageLimits.mediaTypes.includes('image/png')) {
        throw new ImageInputError(`cannot read "${args.file_path}" as video frames: this deployment does not accept image/png frames`, 'IMAGE_UNSUPPORTED_FORMAT')
      }
      const ffprobe = await resolveMediaExecutable(ctx, config.ffprobePath, 'ffprobe', exec.signal)
      const ffmpeg = await resolveMediaExecutable(ctx, config.ffmpegPath, 'ffmpeg', exec.signal)

      const files = await selection.files(exec)
      const { target, info } = await resolveRegularReadTarget(ctx, files, exec, args.file_path)
      const processPath = files.fs.processPath(target)
      const probe = await probeMedia(ctx, config, ffprobe, processPath, target.displayPath, 'VIDEO_UNSUPPORTED_FORMAT', exec.signal)
      if (probe.video === undefined) {
        throw new MediaError(
          `cannot read "${target.displayPath}" as a video: the file carries no video stream${probe.audio === undefined ? '' : ' (it carries an audio stream; use read_audio for audio files)'}; read_video accepts video containers ffprobe can decode, e.g. MP4/MOV/WebM/MKV`,
          'VIDEO_UNSUPPORTED_FORMAT',
        )
      }

      const timestamps = args.timestamps !== undefined
        ? args.timestamps.map(timestamp => clampFrameTimestamp(timestamp, probe.duration))
        : evenFrameTimestamps(probe.duration, args.frames ?? config.videoFrames)
      const displayBase = basename(target.displayPath)
      const frames: VideoFrameValue[] = []
      for (const [index, timestamp] of timestamps.entries()) {
        const data = await extractFramePng(ctx, config, ffmpeg, processPath, target.displayPath, timestamp, exec.signal)
        let ref: ImageAttachmentRef
        try {
          ref = await attachments.saveImage({ data, mediaType: 'image/png', name: `${displayBase} frame ${index + 1}.png` })
        } catch (error: unknown) {
          // Attachment failures keep their AttachmentError codes; only their
          // messages are sharpened to name the frame and the safe next step.
          throw saveFailure(error, attachments, { displayPath: target.displayPath, extension: '.png', mediaType: 'image/png', sniffed: true })
        }
        frames.push({
          attachmentId: ref.attachmentId,
          mediaType: 'image/png',
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          timestamp,
          ...ref.name === undefined ? {} : { name: ref.name },
          ...ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } },
        })
      }
      ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
      return {
        path: processPath,
        video: {
          duration: probe.duration,
          ...probe.formatName === undefined ? {} : { formatName: probe.formatName },
          ...probe.video.codec === undefined ? {} : { codec: probe.video.codec },
          width: probe.video.width,
          height: probe.video.height,
          frames,
        },
      } satisfies VideoReadValue
    },
    presentCall(args): GenericCallView {
      return { card: 'generic', title: `Read video ${args.file_path}`, kind: 'read', locations: [{ path: args.file_path }] }
    },
  }))
}
