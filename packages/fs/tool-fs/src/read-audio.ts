/**
 * The `read_audio` tool: probe one audio file with ffprobe and, when the
 * deployment configures a transcriber, return its transcript alongside the
 * metadata. The output is text only, so the tool needs no image route gate.
 * @module @deepseek-ai/dsh-tool-fs/src/read-audio
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView } from '@deepseek-ai/dsh-tools'
import { MediaError } from './media-error.ts'
import { probeMedia, resolveMediaExecutable, transcribeAudio } from './media.ts'
import type { MediaToolConfig } from './media.ts'
import { resolveRegularReadTarget } from './read-target.ts'
import type { CallFileSelection } from './exec-host.ts'

/** Facts about one audio read that the model-facing envelope carries. */
export interface AudioReadValue {
  /** Canonical absolute path in the filesystem execution world. */
  path: string
  audio: {
    /** Container duration in seconds. */
    duration: number
    /** Container format name reported by the prober. */
    formatName?: string
    /** Audio codec name. */
    codec?: string
    /** Sample rate in Hz. */
    sampleRate?: number
    /** Channel count. */
    channels?: number
    /** Transcript text; absent when this deployment does not transcribe audio. */
    transcript?: string
    /** True when the transcript was cut at the deployment transcript limit. */
    transcriptLossy?: boolean
  }
}

const AUDIO_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true, description: 'Canonical absolute path in the filesystem execution world.' },
    audio: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        duration: { type: 'number', required: true, description: 'Container duration in seconds.' },
        formatName: { type: 'string', description: 'Container format name reported by the prober.' },
        codec: { type: 'string', description: 'Audio codec name.' },
        sampleRate: { type: 'integer', description: 'Sample rate in Hz.' },
        channels: { type: 'integer', description: 'Channel count.' },
        transcript: { type: 'string', description: 'Transcript text; absent when this deployment does not transcribe audio.' },
        transcriptLossy: { type: 'boolean', description: 'True when the transcript was cut at the deployment transcript limit.' },
      },
    },
  },
} as const

/**
 * Format one audio read as the model-facing envelope.
 * @param value - the audio-read outcome.
 * @returns the model-facing envelope text.
 */
export function formatAudioReadOutput(value: AudioReadValue): string {
  const { audio } = value
  const facts = [`audio, ${audio.duration.toFixed(3)} s`]
  if (audio.sampleRate !== undefined) facts.push(`${audio.sampleRate} Hz`)
  if (audio.channels !== undefined) facts.push(`${audio.channels} channel(s)`)
  if (audio.codec !== undefined) facts.push(audio.codec)
  let transcript: string
  if (audio.transcript === undefined) {
    transcript = 'transcript: unavailable (this deployment does not transcribe audio)'
  } else if (audio.transcript.trim().length === 0) {
    transcript = 'transcript: (empty)'
  } else {
    transcript = `transcript:\n${audio.transcript}${audio.transcriptLossy ? '\n(transcript cut at this deployment\'s transcript limit)' : ''}`
  }
  return `<path>${value.path}</path>
<type>audio</type>
<content>
${facts.join(', ')}
${transcript}
</content>`
}

/**
 * Project one structured audio read into its model-facing envelope.
 * @param value - the audio-read outcome.
 * @returns the single text block used by native and nested dispatches.
 */
export function audioReadContent(value: AudioReadValue): ContentBlock[] {
  return [{ type: 'text', text: formatAudioReadOutput(value) }]
}

/**
 * Register the `read_audio` tool into the given context. The composing plugin
 * owns the subprocess gate: `src/index.ts` calls this inside
 * `ctx.inject(['subprocess'], …)` so the tool exists only while a media
 * subprocess runtime is mounted.
 * @param ctx - the registration scope; execution uses the `subprocess` service.
 * @param selection - the plugin's selection of each call's files.
 * @param config - resolved media knobs shared with `read_video`.
 */
export function applyReadAudioTool(ctx: Context, selection: CallFileSelection, config: MediaToolConfig): void {
  ctx.tools.register(defineTool({
    name: 'read_audio',
    description: 'Read an audio file and return its metadata and, when this deployment transcribes audio, its transcript. '
      + 'Do not install audio libraries or attempt speech recognition yourself.',
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the audio file, resolved by the filesystem backend.' },
    },
    output: {
      schema: AUDIO_VALUE_SCHEMA,
      render: (_args, value) => audioReadContent(value),
      presentationMeta: (_args, value) => ({ path: value.path }),
    },
    // Probing and transcription are read-only, so concurrent reads of the same
    // file cannot conflict.
    isConcurrencySafe: () => true,
    host: 'bound',
    async execute(args, exec) {
      if (args.file_path.trim().length === 0) throw new ToolArgsError(['file_path must be a non-empty string'])

      // Every pre-read gate runs before any filesystem I/O so a refusal never
      // leaks partial reads.
      const ffprobe = await resolveMediaExecutable(ctx, config.ffprobePath, 'ffprobe', exec.signal)
      const transcriber = config.audioTranscribeCommand === undefined
        ? undefined
        : await resolveMediaExecutable(ctx, config.audioTranscribeCommand, 'audio transcriber', exec.signal)

      const files = await selection.files(exec)
      const { target, info } = await resolveRegularReadTarget(ctx, files, exec, args.file_path)
      const processPath = files.fs.processPath(target)
      const probe = await probeMedia(ctx, config, ffprobe, processPath, target.displayPath, 'AUDIO_UNSUPPORTED_FORMAT', exec.signal)
      if (probe.audio === undefined) {
        throw new MediaError(
          `cannot read "${target.displayPath}" as audio: the file carries no audio stream${probe.video === undefined ? '' : ' (it carries a video stream; use read_video for video files)'}; read_audio accepts audio containers ffprobe can decode, e.g. MP3/WAV/M4A/OGG/FLAC`,
          'AUDIO_UNSUPPORTED_FORMAT',
        )
      }

      const transcript = transcriber === undefined
        ? undefined
        : await transcribeAudio(ctx, config, transcriber, processPath, target.displayPath, exec.signal)
      ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
      return {
        path: processPath,
        audio: {
          duration: probe.duration,
          ...probe.formatName === undefined ? {} : { formatName: probe.formatName },
          ...probe.audio.codec === undefined ? {} : { codec: probe.audio.codec },
          ...probe.audio.sampleRate === undefined ? {} : { sampleRate: probe.audio.sampleRate },
          ...probe.audio.channels === undefined ? {} : { channels: probe.audio.channels },
          ...transcript === undefined
            ? {}
            : { transcript: transcript.text, ...transcript.lossy ? { transcriptLossy: true } : {} },
        },
      } satisfies AudioReadValue
    },
    presentCall(args): GenericCallView {
      return { card: 'generic', title: `Read audio ${args.file_path}`, kind: 'read', locations: [{ path: args.file_path }] }
    },
  }))
}
