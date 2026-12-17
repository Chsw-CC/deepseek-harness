/**
 * Typed `read_video` and `read_audio` failures. @module @deepseek-ai/dsh-tool-fs/src/media-error
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * Every media-read failure the tools classify themselves, before or around the
 * media subprocesses:
 *
 * - `MEDIA_TOOL_MISSING`: the configured ffmpeg, ffprobe, or transcriber executable cannot be
 *   resolved; install the tool or fix the configured path.
 * - `MEDIA_TIMEOUT`: one media subprocess exceeded the configured `mediaTimeoutMs`; retry, shorten
 *   the input, or raise the timeout.
 * - `VIDEO_UNSUPPORTED_FORMAT`: ffprobe cannot decode the file as video, or it carries no video stream.
 * - `VIDEO_EXTRACT_FAILED`: ffmpeg failed to extract a frame, or the frame exceeded `videoFrameMaxBytes`.
 * - `AUDIO_UNSUPPORTED_FORMAT`: ffprobe cannot decode the file as audio, or it carries no audio stream.
 * - `AUDIO_TRANSCRIBE_FAILED`: the configured transcriber failed or its output exceeded
 *   `audioTranscriptMaxBytes`.
 *
 * Failures the attachment store classifies keep their `AttachmentError` codes; missing and
 * non-regular files keep the `FsError` codes of the shared read pipeline.
 */
export const MEDIA_ERROR_CODES = [
  'MEDIA_TOOL_MISSING',
  'MEDIA_TIMEOUT',
  'VIDEO_UNSUPPORTED_FORMAT',
  'VIDEO_EXTRACT_FAILED',
  'AUDIO_UNSUPPORTED_FORMAT',
  'AUDIO_TRANSCRIBE_FAILED',
] as const

/** One media-read failure code. */
export type MediaErrorCode = typeof MEDIA_ERROR_CODES[number]

/** Typed media-read failure; `code` is one of {@link MEDIA_ERROR_CODES}. */
export class MediaError extends HarnessError {
  override readonly code: MediaErrorCode

  /**
   * @param message - model-facing refusal naming the path and the safe next step.
   * @param code - stable failure code.
   * @param options - standard `cause` chaining.
   */
  constructor(message: string, code: MediaErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'MediaError'
    this.code = code
  }
}
