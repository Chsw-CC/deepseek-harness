/**
 * The `read_video` tool over the REAL file-tools composition: argument
 * validation, the image-capable-route gate, ffprobe/ffmpeg seam failures mapped
 * onto the closed `MediaError` codes, frame-attachment admission, timestamp
 * clamping, and registration lifetime — plus real-ffmpeg cases where the host
 * carries the tools.
 */
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentError, AttachmentStore, type AttachmentId, type ImageAttachmentLimits, type ImageAttachmentRef, type SaveImageAttachment, type StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { SubprocessError } from '@deepseek-ai/dsh-subprocess'
import { CallFileSelection } from '../src/exec-host.ts'
import { applyReadVideoTool, formatVideoReadOutput, videoReadContent, type VideoFrameValue, type VideoReadValue } from '../src/read-video.ts'
import { MediaError } from '../src/media-error.ts'
import { clampFrameTimestamp, evenFrameTimestamps } from '../src/media.ts'
import {
  ScriptedSubprocess,
  agentOn,
  callTool,
  executionMode,
  makeMediaDirs,
  mediaConfig,
  mountMediaFixture,
  probeJson,
  realMediaTools,
  resultText,
} from './media-harness.ts'

/** 1x1 red PNG used as scripted frame bytes. */
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')

let dir: string
let home: string
let disposeDirs: () => Promise<void>

beforeEach(async () => {
  const fixture = await makeMediaDirs('dsh-read-video')
  dir = fixture.dir
  home = fixture.home
  disposeDirs = fixture.dispose
})
afterEach(async () => {
  await disposeDirs()
})

/** Mount the scripted composition; the spec scripts each spawned process. */
async function setup(options: Parameters<typeof mountMediaFixture>[2] = {}): Promise<Context> {
  const ctx = await mountMediaFixture(dir, home, options)
  onTestFinished(async () => { await ctx.fiber.dispose() })
  return ctx
}

function scripted(ctx: Context): ScriptedSubprocess {
  return ctx.subprocess as ScriptedSubprocess
}

function readVideo(ctx: Context, args: unknown, agent?: object) {
  return callTool(ctx, 'read_video', args, agent ?? agentOn('vision-model', dir))
}

/** Answer ffprobe with one document and each ffmpeg frame with the given PNG. */
function serveProbeThenFrames(subprocess: ScriptedSubprocess, document: string, png: Buffer = PNG_1X1): void {
  subprocess.respond = (process) => {
    if (process.spec.argv[0]?.endsWith('ffprobe')) {
      process.reply({ stdout: document })
    } else {
      process.write('stdout', png)
      process.reply({})
    }
  }
}

const FULL_DOCUMENT = probeJson({
  format: { duration: '1.000000', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 320, height: 240 },
    { codec_type: 'audio', codec_name: 'aac' },
  ],
})

describe('evenFrameTimestamps', () => {
  it('samples the midpoint of each equal slice', () => {
    expect(evenFrameTimestamps(1, 3)).toEqual([1 * 0.5 / 3, 1 * 1.5 / 3, 1 * 2.5 / 3])
    expect(evenFrameTimestamps(2, 2)).toEqual([0.5, 1.5])
  })

  it('falls back to the single timestamp 0 for degenerate media', () => {
    expect(evenFrameTimestamps(0, 3)).toEqual([0])
    expect(evenFrameTimestamps(-1, 3)).toEqual([0])
    expect(evenFrameTimestamps(Number.NaN, 3)).toEqual([0])
  })
})

describe('clampFrameTimestamp', () => {
  it('clamps into [0, duration) so -ss never seeks to end-of-stream', () => {
    expect(clampFrameTimestamp(-5, 10)).toBe(0)
    expect(clampFrameTimestamp(5, 10)).toBe(5)
    expect(clampFrameTimestamp(50, 10)).toBe(10 * (1 - 1e-6))
  })

  it('only floors at zero when the duration is degenerate', () => {
    expect(clampFrameTimestamp(3, 0)).toBe(3)
    expect(clampFrameTimestamp(-3, Number.NaN)).toBe(0)
    expect(clampFrameTimestamp(3, -1)).toBe(3)
  })
})

describe('formatVideoReadOutput', () => {
  it('lists the container facts, codec, and one timestamp per frame', () => {
    const value: VideoReadValue = {
      path: '/w/clip.mp4',
      video: {
        duration: 1.5,
        formatName: 'mov,mp4',
        codec: 'h264',
        width: 320,
        height: 240,
        frames: [
          { attachmentId: 'sha256:00', mediaType: 'image/png', bytes: 1, width: 1, height: 1, timestamp: 0.25 },
          { attachmentId: 'sha256:01', mediaType: 'image/png', bytes: 1, width: 1, height: 1, timestamp: 1 },
        ],
      },
    }
    expect(formatVideoReadOutput(value)).toBe(`<path>/w/clip.mp4</path>
<type>video</type>
<content>
video, 1.500 s, 320x240 px, h264; 2 frame(s) attached at 0.250 s, 1.000 s
</content>`)
  })

  it('drops the codec when ffprobe reports none', () => {
    const value: VideoReadValue = {
      path: '/w/clip.mp4',
      video: {
        duration: 0,
        width: 0,
        height: 0,
        frames: [{ attachmentId: 'sha256:00', mediaType: 'image/png', bytes: 1, width: 1, height: 1, timestamp: 0 }],
      },
    }
    expect(formatVideoReadOutput(value)).toContain('video, 0.000 s, 0x0 px; 1 frame(s) attached at 0.000 s')
    expect(formatVideoReadOutput(value)).not.toContain('px,')
  })
})

describe('videoReadContent', () => {
  it('renders the envelope beside one image block per frame reference', () => {
    const frame: VideoFrameValue = {
      attachmentId: 'sha256:00',
      mediaType: 'image/png',
      bytes: 5,
      width: 2,
      height: 3,
      timestamp: 0.5,
      name: 'clip.mp4 frame 1.png',
      originalDimensions: { width: 4, height: 6 },
    }
    const blocks = videoReadContent({ path: '/w/clip.mp4', video: { duration: 1, width: 2, height: 3, frames: [frame, { ...frame, timestamp: 1 }] } })
    expect(blocks[0]).toEqual({ type: 'text', text: formatVideoReadOutput({ path: '/w/clip.mp4', video: { duration: 1, width: 2, height: 3, frames: [frame, { ...frame, timestamp: 1 }] } }) })
    const attachment = {
      attachmentId: 'sha256:00',
      mediaType: 'image/png',
      bytes: 5,
      width: 2,
      height: 3,
      name: 'clip.mp4 frame 1.png',
      originalDimensions: { width: 4, height: 6 },
    }
    expect(blocks.slice(1)).toEqual([
      { type: 'image', attachment },
      { type: 'image', attachment },
    ])
  })
})

describe('read_video argument validation', () => {
  it('rejects an empty path', async () => {
    const ctx = await setup()
    const result = await readVideo(ctx, { file_path: '   ' })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(resultText(result)).toContain('file_path must be a non-empty string')
  })

  it.each([
    [{ frames: 1.5 }, 'frames must be an integer between 1 and 8'],
    [{ frames: 0 }, 'frames must be an integer between 1 and 8'],
    [{ frames: 9 }, 'frames must be an integer between 1 and 8'],
    [{ timestamps: [] }, 'timestamps must contain between 1 and 8 entries'],
    [{ timestamps: [0, 1, 2, 3, 4, 5, 6, 7, 8] }, 'timestamps must contain between 1 and 8 entries'],
    [{ timestamps: [-1] }, 'timestamps must contain non-negative finite seconds'],
  ])('rejects %j', async (args, message) => {
    const ctx = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', ...args })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(resultText(result)).toContain(message)
  })

  it('reports every issue of one call together', async () => {
    const ctx = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 0, timestamps: [0, 1, 2, 3, 4, 5, 6, 7, 8] })
    const text = resultText(result)
    expect(text).toContain('frames must be an integer between 1 and 8')
    expect(text).toContain('timestamps must contain between 1 and 8 entries')
  })
})

describe('read_video over the scripted subprocess seam', () => {
  it('extracts the default frames durably and renders envelope plus image blocks', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT)
    const observed: string[] = []
    ctx.on('fs/observed', target => void observed.push(target.displayPath))
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(false)
    expect(result.content).toHaveLength(4)
    expect(result.content[0]?.type).toBe('text')
    expect(resultText(result)).toContain('<type>video</type>')
    expect(resultText(result)).toContain('video, 1.000 s, 320x240 px, h264; 3 frame(s) attached at 0.167 s, 0.500 s, 0.833 s')
    const images = result.content.slice(1) as { type: string; attachment: ImageAttachmentRef }[]
    for (const [index, image] of images.entries()) {
      expect(image.type).toBe('image')
      expect(image.attachment.mediaType).toBe('image/png')
      expect(image.attachment.name).toBe(`clip.mp4 frame ${index + 1}.png`)
      expect(image.attachment.attachmentId).toMatch(/^sha256:[0-9a-f]{64}$/)
    }
    expect(result.value).toMatchObject({
      video: {
        duration: 1,
        formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
        codec: 'h264',
        width: 320,
        height: 240,
        frames: [
          { mediaType: 'image/png', timestamp: 1 * 0.5 / 3 },
          { mediaType: 'image/png', timestamp: 1 * 1.5 / 3 },
          { mediaType: 'image/png', timestamp: 1 * 2.5 / 3 },
        ],
      },
    })
    expect(observed).toEqual([join(dir, 'clip.mp4')])
  })

  it('probes with ffprobe and extracts each frame through the scale filter', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT)
    await readVideo(ctx, { file_path: 'clip.mp4' })

    const spawns = scripted(ctx).processes.map(process => process.spec.argv)
    expect(spawns[0]).toEqual(['/fixture/ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', join(dir, 'clip.mp4')])
    expect(spawns.slice(1).map(argv => argv[argv.indexOf('-ss') + 1])).toEqual(['0.167', '0.500', '0.833'])
    for (const argv of spawns.slice(1)) {
      expect(argv).toEqual(expect.arrayContaining(['-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1']))
      expect(argv[argv.indexOf('-vf') + 1]).toBe("scale=w='min(768,iw)':h='min(768,ih)':force_original_aspect_ratio=decrease")
    }
  })

  it('honors timestamps over frames and clamps them below end-of-stream', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', timestamps: [0.25, 10] })

    expect(result.isError).toBe(false)
    const argv = scripted(ctx).processes.slice(1).map(process => process.spec.argv[process.spec.argv.indexOf('-ss') + 1])
    expect(argv).toEqual(['0.250', '1.000'])
    expect(result.value).toMatchObject({ video: { frames: [{ timestamp: 0.25 }, { timestamp: 1 * (1 - 1e-6) }] } })
  })

  it('reports a one-frame read whose stream facts ffprobe leaves out', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenFrames(scripted(ctx), probeJson({ format: { duration: '2.000' }, streams: [{ codec_type: 'video' }] }))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain('video, 2.000 s, 0x0 px; 1 frame(s) attached at 1.000 s')
    expect(result.value).toMatchObject({ video: { width: 0, height: 0, frames: [{ timestamp: 1 }] } })
  })

  it.each([
    ['stream duration', { streams: [{ codec_type: 'video', duration: '3.000' }] }, '3.000'],
    ['audio stream duration', { streams: [{ codec_type: 'video' }, { codec_type: 'audio', duration: '4.000' }] }, '4.000'],
    ['no duration at all', { streams: [{ codec_type: 'video' }] }, '0.000'],
    ['a negative duration floored at zero', { format: { duration: '-1' }, streams: [{ codec_type: 'video' }] }, '0.000'],
  ])('derives the duration from %s', async (_label, document, duration) => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenFrames(scripted(ctx), probeJson(document))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(false)
    expect(resultText(result)).toContain(`video, ${duration} s`)
    expect(result.value).toMatchObject({ video: { frames: [{ timestamp: duration === '0.000' ? 0 : Number(duration) / 2 }] } })
  })

  it('keeps the frame references a store returns without name or storage reduction', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    /** Store echoing bare references; deployments may strip names entirely. */
    class BareStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = Object.freeze({
        maxImageBytes: 4194304,
        maxImagesPerMessage: 8,
        maxMessageImageBytes: 4194304,
        maxImagePixels: 1,
        maxImageDimension: 1,
        mediaTypes: Object.freeze(['image/png'] as const),
      })

      validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.resolve()
      }

      saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.resolve({ attachmentId: 'sha256:00' as AttachmentId, mediaType: 'image/png', bytes: 1, width: 1, height: 1 })
      }

      readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
        return Promise.reject(new Error('unreachable in this test'))
      }
    }
    const ctx = await setup({ attachments: false, toolFs: { readVideo: true, readAudio: false } })
    await ctx.plugin(BareStore)
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ video: { frames: [{ attachmentId: 'sha256:00' }] } })
    expect(result.value).not.toHaveProperty('video.frames.0.name')
    expect(result.value).not.toHaveProperty('video.frames.0.originalDimensions')
  })

  it('carries the storage reduction facts through to the model', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    /** Store reporting one stored copy below the original dimensions. */
    class DownscalingStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = Object.freeze({
        maxImageBytes: 4194304,
        maxImagesPerMessage: 8,
        maxMessageImageBytes: 4194304,
        maxImagePixels: 1,
        maxImageDimension: 1,
        mediaTypes: Object.freeze(['image/png'] as const),
      })

      validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.resolve()
      }

      saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.resolve({
          attachmentId: 'sha256:00' as AttachmentId,
          mediaType: 'image/png',
          bytes: 1,
          width: 1,
          height: 1,
          name: 'clip.mp4 frame 1.png',
          originalDimensions: { width: 2, height: 2 },
        })
      }

      readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
        return Promise.reject(new Error('unreachable in this test'))
      }
    }
    const ctx = await setup({ attachments: false, toolFs: { readVideo: true, readAudio: false } })
    await ctx.plugin(DownscalingStore)
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({
      video: { frames: [{ name: 'clip.mp4 frame 1.png', originalDimensions: { width: 2, height: 2 } }] },
    })
    expect(result.content.slice(1)).toMatchObject([
      { type: 'image', attachment: { originalDimensions: { width: 2, height: 2 }, mediaType: 'image/png' } },
    ])
  })

  it('refuses a frame over the deployment byte budget', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup({ toolFs: { videoFrameMaxBytes: 4 } })
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT, Buffer.alloc(64, 7))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain("exceeds this deployment's 4-byte frame limit")
    expect(scripted(ctx).processes[1]?.terminated).toBe(true)
  })

  it('names only the first stderr line, bounded to 200 characters, when ffmpeg fails', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_DOCUMENT })
      } else {
        process.reply({ exitCode: 1, stderr: `${'x'.repeat(240)}\nsecond line` })
      }
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain(`ffmpeg failed to extract the frame at 0.500 s (${'x'.repeat(200)})`)
    expect(resultText(result)).not.toContain('second line')
  })

  it('reports an empty ffmpeg success as a failed extraction', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_DOCUMENT })
      } else {
        process.reply({})
      }
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain('(no diagnostics)')
  })

  it('refuses when ffprobe exceeds the media timeout', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup({ toolFs: { mediaTimeoutMs: 25 } })
    scripted(ctx).respond = () => undefined
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TIMEOUT' })
    expect(resultText(result)).toContain("ffprobe exceeded this deployment's 25 ms media timeout")
  })

  it('refuses when frame extraction exceeds the media timeout', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup({ toolFs: { mediaTimeoutMs: 25 } })
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) process.reply({ stdout: FULL_DOCUMENT })
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TIMEOUT' })
    expect(resultText(result)).toContain("ffmpeg exceeded this deployment's 25 ms media timeout extracting the frame at 0.500 s")
  })

  it('maps an undecodable file onto VIDEO_UNSUPPORTED_FORMAT with the safe hint', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => { process.reply({ exitCode: 1, stderr: 'Invalid data found when processing input' }) }
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('ffprobe cannot decode it as media (Invalid data found when processing input)')
    expect(resultText(result)).toContain('read_video accepts video containers ffprobe can decode, e.g. MP4/MOV/WebM/MKV')
  })

  it('explains unparseable probe metadata', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => { process.reply({ stdout: 'not json' }) }
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('ffprobe produced unparseable metadata; the file may be corrupt')
  })

  it('steers audio-only files to read_audio', async () => {
    await writeFile(join(dir, 'tone.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenFrames(scripted(ctx), probeJson({
      format: { duration: '1.000' },
      streams: [{ codec_type: 'audio', codec_name: 'aac' }],
    }))
    const result = await readVideo(ctx, { file_path: 'tone.mp4' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('the file carries no video stream (it carries an audio stream; use read_audio for audio files)')
  })

  it('names a stream-less container without a cross-tool hint', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    serveProbeThenFrames(scripted(ctx), probeJson({ format: { duration: '1.000' } }))
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('the file carries no video stream; read_video accepts video containers')
    expect(resultText(result)).not.toContain('use read_audio')
  })

  it.each([
    ['ffprobe', 'ffprobe executable "ffprobe" was not found'],
    ['ffmpeg', 'ffmpeg executable "ffmpeg" was not found'],
  ])('refuses when %s cannot be resolved', async (tool, message) => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).lookup = command => (command === tool
      ? Promise.reject(new SubprocessError('lookup found nothing', 'SUBPROCESS_EXECUTABLE_NOT_FOUND'))
      : Promise.resolve(`/fixture/${command}`))
    scripted(ctx).respond = (process) => { process.reply({ stdout: FULL_DOCUMENT }) }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TOOL_MISSING' })
    expect(resultText(result)).toContain(message)
    expect(resultText(result)).toContain('install')
  })

  it('maps a spawn ENOENT onto the missing-tool refusal', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).spawnError = spec => (spec.argv[0]?.endsWith('ffmpeg')
      ? new SubprocessError('spawn ENOENT', 'SUBPROCESS_SPAWN_NOT_FOUND')
      : undefined)
    scripted(ctx).respond = (process) => { process.reply({ stdout: FULL_DOCUMENT }) }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'MEDIA_TOOL_MISSING' })
    expect(resultText(result)).toContain('ffmpeg executable "ffmpeg" was not found')
  })

  it('maps any other spawn failure onto the extraction refusal', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).spawnError = spec => (spec.argv[0]?.endsWith('ffmpeg') ? new Error('provider exploded') : undefined)
    scripted(ctx).respond = (process) => { process.reply({ stdout: FULL_DOCUMENT }) }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain('ffmpeg failed to run (provider exploded)')
  })

  it.each([
    ['a provider failure', new Error('the pipe gave up'), { name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' }, 'failed to run (the pipe gave up)'],
    ['a missing executable', new SubprocessError('spawn ENOENT', 'SUBPROCESS_SPAWN_NOT_FOUND'), { name: 'MediaError', code: 'MEDIA_TOOL_MISSING' }, 'ffmpeg executable "ffmpeg" was not found'],
  ])('classifies a settled exit that rejects as %s', async (_label, error, info, message) => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_DOCUMENT })
      } else {
        process.fail(error)
      }
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual(info)
    expect(resultText(result)).toContain(message)
  })

  it('classifies a failed stdout stream as a failed run', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_DOCUMENT })
      } else {
        process.failStdout(new Error('stream severed'))
      }
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain('ffmpeg failed to run (stream severed)')
  })

  it('keeps a classified stream failure unchanged', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_DOCUMENT })
      } else {
        process.failStdout(new MediaError('already classified', 'VIDEO_EXTRACT_FAILED'))
      }
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('already classified')
  })

  it('refuses a provider that drops the piped frame stream', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).omitPipeHandles = true
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain('internal: ffmpeg stdout was not piped')
  })

  it('classifies a caller abort during extraction as a failed extraction', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    const controller = new AbortController()
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_DOCUMENT })
      } else {
        controller.abort()
      }
    }
    const result = await callTool(ctx, 'read_video', { file_path: 'clip.mp4', frames: 1 }, agentOn('vision-model', dir), controller.signal)

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
  })

  it('classifies a provider that fails without an Error', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).spawnError = spec => (spec.argv[0]?.endsWith('ffmpeg') ? 'bare provider failure' : undefined)
    scripted(ctx).respond = (process) => { process.reply({ stdout: FULL_DOCUMENT }) }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain('ffmpeg failed to run (unknown error)')
  })

  it('reports no diagnostics when a provider keeps no collected stderr', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    scripted(ctx).omitCollectReaders = spec => !spec.argv[0]?.endsWith('ffprobe')
    scripted(ctx).respond = (process) => {
      if (process.spec.argv[0]?.endsWith('ffprobe')) {
        process.reply({ stdout: FULL_DOCUMENT })
      } else {
        process.write('stdout', PNG_1X1)
        process.reply({ exitCode: 1 })
      }
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain('ffmpeg failed to extract the frame at 0.500 s (no diagnostics)')
  })

  it('refuses execution without an attachment service', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup({ attachments: false, toolFs: { readVideo: false, readAudio: false } })
    applyReadVideoTool(ctx, new CallFileSelection(ctx), mediaConfig())
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
    expect(resultText(result)).toContain('no attachment store is mounted')
  })

  it('refuses a frame media type the deployment does not accept', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    /** Store whose deployment accepts JPEG only. */
    class JpegOnlyStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = Object.freeze({
        maxImageBytes: 4194304,
        maxImagesPerMessage: 8,
        maxMessageImageBytes: 4194304,
        maxImagePixels: 1,
        maxImageDimension: 1,
        mediaTypes: Object.freeze(['image/jpeg'] as const),
      })

      validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.reject(new Error('unreachable: the tool refuses before validation'))
      }

      saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.reject(new Error('unreachable: the tool refuses before save'))
      }

      readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
        return Promise.reject(new Error('unreachable in this test'))
      }
    }
    const ctx = await setup({ attachments: false, toolFs: { readVideo: true, readAudio: false } })
    await ctx.plugin(JpegOnlyStore)
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ImageInputError', code: 'IMAGE_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('cannot read "clip.mp4" as video frames: this deployment does not accept image/png frames')
  })

  it('sharpens an attachment admission failure and passes other defects through', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    /** Store failing with one classified and one unclassified error. */
    class FailingStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = Object.freeze({
        maxImageBytes: 10,
        maxImagesPerMessage: 8,
        maxMessageImageBytes: 4194304,
        maxImagePixels: 100,
        maxImageDimension: 2000,
        mediaTypes: Object.freeze(['image/png'] as const),
      })

      validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.resolve()
      }

      saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.reject(new AttachmentError('raw admission failure', 'IMAGE_TOO_LARGE'))
      }

      readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
        return Promise.reject(new Error('unreachable in this test'))
      }
    }
    const ctx = await setup({ attachments: false, toolFs: { readVideo: true, readAudio: false } })
    await ctx.plugin(FailingStore)
    serveProbeThenFrames(scripted(ctx), FULL_DOCUMENT)
    const classified = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })

    expect(classified.isError).toBe(true)
    expect(classified.error?.info).toEqual({ name: 'AttachmentError', code: 'IMAGE_TOO_LARGE' })
    expect(resultText(classified)).toContain("the image cannot be stored within the deployment's byte limits; downscale the image and read the smaller copy")

    class DefectStore extends FailingStore {
      override saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.reject(new Error('store defect'))
      }
    }
    const defectCtx = await setup({ attachments: false, toolFs: { readVideo: true, readAudio: false } })
    await defectCtx.plugin(DefectStore)
    serveProbeThenFrames(scripted(defectCtx), FULL_DOCUMENT)
    const defect = await readVideo(defectCtx, { file_path: 'clip.mp4', frames: 1 })

    expect(defect.isError).toBe(true)
    expect(resultText(defect)).toContain('store defect')
  })

  it('reports a missing file and a directory target through the fs vocabulary', async () => {
    await mkdir(join(dir, 'folder.mp4'))
    const ctx = await setup()
    const missing = await readVideo(ctx, { file_path: 'absent.mp4' })

    expect(missing.isError).toBe(true)
    expect(missing.error?.info).toEqual({ name: 'FsError', code: 'FS_NOT_FOUND' })

    const directory = await readVideo(ctx, { file_path: 'folder.mp4' })
    expect(directory.isError).toBe(true)
    expect(directory.error?.info).toEqual({ name: 'FsError', code: 'FS_NOT_REGULAR_FILE' })
  })

  it('refuses a text-only route before any media work', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn('text-model', dir))

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ImageInputError', code: 'MODEL_DOES_NOT_SUPPORT_IMAGES' })
    expect(resultText(result)).toContain('does not declare image input')
    expect(scripted(ctx).processes).toEqual([])
  })

  it('refuses an unresolved route', async () => {
    await writeFile(join(dir, 'clip.mp4'), 'container')
    const ctx = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn(undefined, dir))

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' })
    expect(resultText(result)).toContain('route could not be resolved')
  })
})

describe('read_video registration surface', () => {
  const mediaOnly = { read: false, write: false, edit: false, readImage: false } as const

  it('registers both media tools only while attachments and subprocess are mounted', async () => {
    const ctx = await setup({ toolFs: mediaOnly })
    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['read_audio', 'read_video'])
    expect(ctx.tools.get('read_video')?.host).toBe('bound')
    expect(ctx.tools.get('read_audio')?.host).toBe('bound')
  })

  it.each([
    [{ readVideo: false }, ['read_audio']],
    [{ readAudio: false }, ['read_video']],
  ])('honors %j', async (config, names) => {
    const ctx = await setup({ toolFs: { ...mediaOnly, ...config } })
    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(names)
  })

  it('withdraws and restores registration with the attachments and subprocess services', async () => {
    const ctx = await mountMediaFixture(dir, home, {
      toolFs: mediaOnly,
      attachments: false,
      llm: false,
      subprocess: 'none',
    })
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const names = () => ctx.tools.getAll().map(tool => tool.name).sort()
    expect(names()).toEqual([])

    // read_video registers only when both the attachment store and the subprocess seam are mounted.
    const attachments = await ctx.plugin(LocalAttachmentStore, { dshHome: home })
    expect(names()).toEqual([])

    const subprocessFiber = await ctx.plugin(ScriptedSubprocess)
    expect(names()).toEqual(['read_audio', 'read_video'])

    await attachments.dispose()
    expect(names()).toEqual(['read_audio'])

    // Disposing the subprocess seam withdraws the remaining media tool.
    await subprocessFiber.dispose()
    expect(names()).toEqual([])
  })

  it('declares both tools parallel-safe and presents read-family cards', async () => {
    const ctx = await setup()
    expect(executionMode(ctx, 'read_video', { file_path: 'clip.mp4' })).toEqual({ kind: 'parallel' })
    expect(executionMode(ctx, 'read_audio', { file_path: 'tone.wav' })).toEqual({ kind: 'parallel' })
    expect(ctx.tools.get('read_video')?.presentCall?.({ file_path: 'clip.mp4' })).toEqual({
      card: 'generic',
      title: 'Read video clip.mp4',
      kind: 'read',
      locations: [{ path: 'clip.mp4' }],
    })
    expect(ctx.tools.get('read_audio')?.presentCall?.({ file_path: 'tone.wav' })).toEqual({
      card: 'generic',
      title: 'Read audio tone.wav',
      kind: 'read',
      locations: [{ path: 'tone.wav' }],
    })
  })
})

describe.skipIf(!realMediaTools)('read_video over real media', () => {
  /** Encode one 1 s test pattern the host's ffmpeg accepts. */
  function realClip(name: string): string {
    const target = join(dir, name)
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x48:rate=10',
      '-pix_fmt', 'yuv420p', '-y', target,
    ], { stdio: 'ignore' })
    return target
  }

  it('extracts real frames into durable PNG attachments', async () => {
    realClip('clip.mp4')
    const ctx = await setup({ subprocess: 'local' })
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })

    expect(result.isError).toBe(false)
    expect(result.content).toHaveLength(4)
    const images = result.content.slice(1) as { type: string; attachment: ImageAttachmentRef }[]
    for (const image of images) {
      expect(image.attachment.mediaType).toBe('image/png')
      expect(image.attachment.bytes).toBeGreaterThan(8)
    }
    expect(resultText(result)).toContain('<type>video</type>')
    expect(resultText(result)).toContain('64x48 px')
    expect(resultText(result)).toContain('3 frame(s) attached at 0.167 s, 0.500 s, 0.833 s')

    const attachments = ctx.get('attachments')
    if (attachments === undefined) throw new Error('expected the attachment service')
    const stored = await attachments.readImage(images[0]!.attachment)
    expect(Buffer.from(stored.data).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  })

  it('reports a timestamp past the final frame as a failed extraction', async () => {
    realClip('clip.mp4')
    const ctx = await setup({ subprocess: 'local' })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', timestamps: [10] })

    // The clamp keeps the seek below end-of-stream, but the final frame of a
    // 1 s clip lies at 0.9 s: no frame follows the clamped seek point.
    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_EXTRACT_FAILED' })
    expect(resultText(result)).toContain('the timestamp outside its range')
  })

  it('steers a real audio-only file to read_audio', async () => {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', join(dir, 'tone.wav')], { stdio: 'ignore' })
    const ctx = await setup({ subprocess: 'local' })
    const result = await readVideo(ctx, { file_path: 'tone.wav' })

    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'MediaError', code: 'VIDEO_UNSUPPORTED_FORMAT' })
    expect(resultText(result)).toContain('use read_audio for audio files')
  })
})
