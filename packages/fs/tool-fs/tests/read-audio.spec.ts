/**
 * The `read_audio` tool over the REAL file-tools composition: argument
 * validation, ffprobe metadata parsing and duration fallbacks, the optional
 * configured transcriber (substitution, transcript caps, failures), and
 * registration lifetime — plus real-media cases where the host carries the
 * tools. The output is text only, so no route gate applies.
 */
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import { CallFileSelection } from '../src/exec-host.ts'
import { applyReadAudioTool, audioReadContent, formatAudioReadOutput, type AudioReadValue } from '../src/read-audio.ts'
import {
  ScriptedSubprocess,
  agentOn,
  callTool,
  makeMediaDirs,
  mediaConfig,
  mountMediaFixture,
  probeJson,
  realMediaTools,
  resultText,
} from './media-harness.ts'

const FULL_AUDIO_DOCUMENT = probeJson({
  format: { duration: '1.500000', format_name: 'wav' },
  streams: [{ codec_type: 'audio', codec_name: 'pcm_s16le', sample_rate: '48000', channels: 2 }],
})

let dir: string
let home: string
let disposeDirs: () => Promise<void>

beforeEach(async () => {
  const fixture = await makeMediaDirs('dsh-read-audio')
  dir = fixture.dir
  home = fixture.home
  disposeDirs = fixture.dispose
})
afterEach(async () => {
  await disposeDirs()
})

async function setup(options: Parameters<typeof mountMediaFixture>[2] = {}): Promise<Context> {
  const ctx = await mountMediaFixture(dir, home, options)
  onTestFinished(async () => { await ctx.fiber.dispose() })
  return ctx
}

function scripted(ctx: Context): ScriptedSubprocess {
  return ctx.subprocess as ScriptedSubprocess
}

function readAudio(ctx: Context, args: unknown) {
  return callTool(ctx, 'read_audio', args, agentOn('vision-model', dir))
}

/** Answer ffprobe with one document and the transcriber with one transcript. */
function serveProbeThenTranscript(subprocess: ScriptedSubprocess, document: string, transcript = '', options: { lossy?: boolean; exitCode?: number } = {}): void {
  subprocess.respond = (process) => {
    if (process.spec.argv[0]?.endsWith('ffprobe')) {
      process.reply({ stdout: document })
    } else {
      process.reply({ stdout: transcript, stdoutLossy: options.lossy ?? false, exitCode: options.exitCode ?? 0 })
    }
  }
}

describe('formatAudioReadOutput', () => {
  it('lists every probe fact and the transcript text', () => {
    const value: AudioReadValue = {
      path: '/w/tone.wav',
      audio: {
        duration: 1.5,
        formatName: 'wav',
        codec: 'pcm_s16le',
        sampleRate: 48000,
        channels: 2,
        transcript: 'hello world',
      },
    }
    expect(formatAudioReadOutput(value)).toBe(`<path>/w/tone.wav</path>
<type>audio</type>
<content>
audio, 1.500 s, 48000 Hz, 2 channel(s), pcm_s16le
transcript:
hello world
</content>`)
  })

  it('drops the optional facts ffprobe leaves out', () => {
    const value: AudioReadValue = { path: '/w/tone.wav', audio: { duration: 0 } }
    expect(formatAudioReadOutput(value)).toContain('<content>\naudio, 0.000 s\n')
  })

  it('marks a transcript this deployment does not produce, an empty one, and a cut one', () => {
    const base = { path: '/w/tone.wav', audio: { duration: 1 } }
    expect(formatAudioReadOutput(base)).toContain('transcript: unavailable (this deployment does not transcribe audio)')
    expect(formatAudioReadOutput({ ...base, audio: { ...base.audio, transcript: '   ' } })).toContain('transcript: (empty)')
    expect(formatAudioReadOutput({ ...base, audio: { ...base.audio, transcript: 'words', transcriptLossy: true } }))
      .toContain('transcript:\nwords\n(transcript cut at this deployment\'s transcript limit)')
    expect(formatAudioReadOutput({ ...base, audio: { ...base.audio, transcript: 'words' } }))
      .toContain('transcript:\nwords\n</content>')
  })
})

describe('audioReadContent', () => {
  it('renders one text block', () => {
    const value: AudioReadValue = { path: '/w/tone.wav', audio: { duration: 1 } }
    expect(audioReadContent(value)).toEqual([{ type: 'text', text: formatAudioReadOutput(value) }])
  })
})

describe('read_audio argument validation', () => {
  it('rejects an empty path', async () => {
    const ctx = await setup()
    const result = await readAudio(ctx, { file_path: '   ' })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(resultText(result)).toContain('file_path must be a non-empty string')
  })
})

describe('read_audio over the scripted subprocess seam', () => {
  it('returns the probe metadata without a transcript when none is configured', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup()
    serveProbeThenTranscript(scripted(ctx), FULL_AUDIO_DOCUMENT)
    const observed: string[] = []
    ctx.on('fs/observed', target => void observed.push(target.displayPath))
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(result.content).toHaveLength(1)
    expect(resultText(result)).toContain('audio, 1.500 s, 48000 Hz, 2 channel(s), pcm_s16le')
    expect(resultText(result)).toContain('transcript: unavailable (this deployment does not transcribe audio)')
    expect(result.value).toMatchObject({
      audio: { duration: 1.5, formatName: 'wav', codec: 'pcm_s16le', sampleRate: 48000, channels: 2 },
    })
    expect(result.value).not.toHaveProperty('audio.transcript')
    expect(observed).toEqual([join(dir, 'tone.wav')])
    // No transcriber is configured, so exactly one process ran.
    expect(scripted(ctx).processes).toHaveLength(1)
  })

  it('reports only the facts ffprobe provides and derives the duration from the stream', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup()
    serveProbeThenTranscript(scripted(ctx), probeJson({
      streams: [{ codec_type: 'audio', duration: '3.000', sample_rate: 'not-a-number' }],
    }))
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('audio, 3.000 s\ntranscript: unavailable')
    expect(result.value).toMatchObject({ audio: { duration: 3 } })
    expect(result.value).not.toHaveProperty('audio.formatName')
    expect(result.value).not.toHaveProperty('audio.codec')
    expect(result.value).not.toHaveProperty('audio.sampleRate')
    expect(result.value).not.toHaveProperty('audio.channels')
  })

  it('floors a negative duration at zero', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup()
    serveProbeThenTranscript(scripted(ctx), probeJson({
      format: { duration: '-1' },
      streams: [{ codec_type: 'audio' }],
    }))
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('audio, 0.000 s')
    expect(result.value).toMatchObject({ audio: { duration: 0 } })
  })

  it('substitutes the audio path into the transcriber arguments and returns its transcript', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({
      toolFs: { audioTranscribeCommand: 'whisper', audioTranscribeArgs: ['--file', '{input}', '--again', '{input}'] },
    })
    serveProbeThenTranscript(scripted(ctx), FULL_AUDIO_DOCUMENT, 'spoken words')
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('transcript:\nspoken words')
    expect(result.value).toMatchObject({ audio: { transcript: 'spoken words' } })
    expect(result.value).not.toHaveProperty('audio.transcriptLossy')
    const transcriber = scripted(ctx).processes[1]
    expect(transcriber?.spec.argv).toEqual(['/fixture/whisper', '--file', join(dir, 'tone.wav'), '--again', join(dir, 'tone.wav')])
  })

  it('marks a transcript cut at the deployment cap', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({ toolFs: { audioTranscribeCommand: 'whisper' } })
    serveProbeThenTranscript(scripted(ctx), FULL_AUDIO_DOCUMENT, 'cut words', { lossy: true })
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ audio: { transcript: 'cut words', transcriptLossy: true } })
    expect(resultText(result)).toContain('(transcript cut at this deployment\'s transcript limit)')
  })

  it('renders an empty transcript as its own state', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({ toolFs: { audioTranscribeCommand: 'whisper' } })
    serveProbeThenTranscript(scripted(ctx), FULL_AUDIO_DOCUMENT, '  ')
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ audio: { transcript: '  ' } })
    expect(resultText(result)).toContain('transcript: (empty)')
  })

  it('refuses when the configured transcriber cannot be resolved', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({ toolFs: { audioTranscribeCommand: 'whisper' } })
    scripted(ctx).lookup = command => (command === 'whisper'
      ? Promise.reject(new SubprocessError('lookup found nothing', 'SUBPROCESS_EXECUTABLE_NOT_FOUND'))
      : Promise.resolve(`/fixture/${command}`))
    serveProbeThenTranscript(scripted(ctx), FULL_AUDIO_DOCUMENT)
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TOOL_MISSING' })
    expect(resultText(result)).toContain('audio transcriber executable "whisper" was not found')
    // The refusal precedes any filesystem work, so ffprobe never ran.
    expect(scripted(ctx).processes).toEqual([])
  })

  it('reports a transcriber that fails to spawn', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({ toolFs: { audioTranscribeCommand: 'whisper' } })
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) process.reply({ stdout: FULL_AUDIO_DOCUMENT })
    }
    scripted(ctx).spawnError = spec => (spec.argv[0]?.endsWith('whisper') ? new Error('fork refused') : undefined)
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_TRANSCRIBE_FAILED' })
    expect(resultText(result)).toContain('audio transcriber failed to run (fork refused)')
  })

  it('reports the exit code and first diagnostic of a failing transcriber', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({ toolFs: { audioTranscribeCommand: 'whisper' } })
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_AUDIO_DOCUMENT })
      } else {
        process.reply({ exitCode: 3, stderr: 'model weights missing' })
      }
    }
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_TRANSCRIBE_FAILED' })
    expect(resultText(result)).toContain('audio transcriber exited with code 3 (model weights missing)')
    expect(resultText(result)).toContain("check the deployment's transcription setup")
  })

  it('refuses when the transcriber exceeds the media timeout', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({ toolFs: { audioTranscribeCommand: 'whisper', mediaTimeoutMs: 25 } })
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) process.reply({ stdout: FULL_AUDIO_DOCUMENT })
    }
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TIMEOUT' })
    expect(resultText(result)).toContain("audio transcriber exceeded this deployment's 25 ms media timeout")
  })

  it('steers video-only files to read_video and names stream-less files', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenTranscript(scripted(ctx), probeJson({
      format: { duration: '1.000' },
      streams: [{ codec_type: 'video', codec_name: 'h264' }],
    }))
    const videoOnly = await readAudio(ctx, { file_path: 'clip.mp4' })

    expect(videoOnly.isError).toBe(true)
    expect(videoOnly.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_UNSUPPORTED_FORMAT' })
    expect(resultText(videoOnly)).toContain('the file carries no audio stream (it carries a video stream; use read_video for video files)')

    serveProbeThenTranscript(scripted(ctx), probeJson({ format: { duration: '1.000' }, streams: [] }))
    const streamless = await readAudio(ctx, { file_path: 'clip.mp4' })

    expect(streamless.isError).toBe(true)
    expect(streamless.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_UNSUPPORTED_FORMAT' })
    expect(resultText(streamless)).toContain('the file carries no audio stream; read_audio accepts audio containers ffprobe can decode, e.g. MP3/WAV/M4A/OGG/FLAC')
    expect(resultText(streamless)).not.toContain('use read_video')
  })

  it('maps an undecodable file and unparseable metadata onto AUDIO_UNSUPPORTED_FORMAT', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => { process.reply({ exitCode: 1, stderr: 'Invalid data found' }) }
    const undecodable = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(undecodable.isError).toBe(true)
    expect(undecodable.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_UNSUPPORTED_FORMAT' })
    expect(resultText(undecodable)).toContain('ffprobe cannot decode it as media (Invalid data found)')
    expect(resultText(undecodable)).toContain('read_audio accepts audio containers ffprobe can decode')

    scripted(ctx).respond = (process) => { process.reply({ stdout: 'not json' }) }
    const unparseable = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(unparseable.isError).toBe(true)
    expect(unparseable.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_UNSUPPORTED_FORMAT' })
    expect(resultText(unparseable)).toContain('ffprobe produced unparseable metadata')
  })

  it('explains a provider that keeps no collected probe output', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup()
    scripted(ctx).omitCollectReaders = () => true
    scripted(ctx).respond = (process) => { process.reply({}) }
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('ffprobe produced unparseable metadata')
  })

  it('refuses when ffprobe cannot be resolved', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup()
    scripted(ctx).lookup = () => Promise.reject(new SubprocessError('lookup found nothing', 'SUBPROCESS_EXECUTABLE_NOT_FOUND'))
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TOOL_MISSING' })
    expect(resultText(result)).toContain('ffprobe executable "ffprobe" was not found')
    expect(scripted(ctx).processes).toEqual([])
  })

  it('refuses execution without a subprocess service', async () => {
    await writeFile(join(dir, 'tone.wav'), 'container')
    const ctx = await setup({ subprocess: 'none', toolFs: { readVideo: false, readAudio: false } })
    applyReadAudioTool(ctx, new CallFileSelection(ctx), mediaConfig())
    expect(ctx.tools.get('read_audio')).toBeDefined()
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TOOL_MISSING' })
    expect(resultText(result)).toContain('this deployment\'s ffprobe executable "ffprobe" was not found')
  })
})

describe('read_audio registration surface', () => {
  it('registers without an attachment store and withdraws with the subprocess seam', async () => {
    const ctx = await mountMediaFixture(dir, home, {
      toolFs: { read: false, write: false, edit: false },
      attachments: false,
      llm: false,
    })
    onTestFinished(async () => { await ctx.fiber.dispose() })
    expect(ctx.tools.getAll().map(tool => tool.name)).toEqual(['read_audio'])
    expect(ctx.tools.get('read_audio')?.host).toBe('bound')
    expect(ctx.tools.get('read_audio')?.presentCall?.({ file_path: 'tone.wav' })).toEqual({
      card: 'generic',
      title: 'Read audio tone.wav',
      kind: 'read',
      locations: [{ path: 'tone.wav' }],
    })
  })

  it('holds no read_audio while the tool is disabled', async () => {
    const ctx = await setup({ toolFs: { read: false, write: false, edit: false, readImage: false, readVideo: false, readAudio: false } })
    expect(ctx.tools.getAll()).toEqual([])
  })
})

describe.skipIf(!realMediaTools)('read_audio over real media', () => {
  /** Encode one 1 s sine tone the host's ffmpeg accepts. */
  function realTone(): string {
    const target = join(dir, 'tone.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', target], { stdio: 'ignore' })
    return target
  }

  it('reads real audio metadata without a transcript', async () => {
    realTone()
    const ctx = await setup({ subprocess: 'local' })
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('<type>audio</type>')
    expect(resultText(result)).toContain('audio, 1.000 s, 44100 Hz, 1 channel(s)')
    expect(resultText(result)).toContain('transcript: unavailable (this deployment does not transcribe audio)')
  })

  it('runs the configured transcriber to completion', async () => {
    realTone()
    const ctx = await setup({
      subprocess: 'local',
      toolFs: {
        audioTranscribeCommand: process.execPath,
        audioTranscribeArgs: ['-e', 'process.stdout.write("heard " + process.argv[1].slice(-8))', '{input}'],
      },
    })
    const result = await readAudio(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('transcript:\nheard tone.wav')
    expect(result.value).toMatchObject({ audio: { transcript: 'heard tone.wav' } })
  })

  it('steers a real video-only file to read_video', async () => {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x48:rate=10', '-pix_fmt', 'yuv420p', '-y', join(dir, 'clip.mp4')], { stdio: 'ignore' })
    const ctx = await setup({ subprocess: 'local' })
    const result = await readAudio(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'AUDIO_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('use read_video for video files')
  })
})
