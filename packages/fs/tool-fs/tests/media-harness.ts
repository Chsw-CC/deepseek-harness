/**
 * Scripted `subprocess` seam and shared mounting for the `read_video` and
 * `read_audio` specs. Each spec scripts the probe documents, frame PNGs,
 * transcripts, exit codes, and failure modes its tools consume, so the suites
 * pin behavior without depending on host media tools; the real-media cases
 * mount `LocalSubprocessRuntime` and the host's ffmpeg/ffprobe instead.
 */
import { PassThrough } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { executeToolFixture, executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import * as FsPolicy from '@deepseek-ai/dsh-fs-observation-policy'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import type { ToolCallId, LlmModelInfo, LlmResolvedModelInfo, Message, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessCollectedOutputs,
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputReader,
  SubprocessSpawnSpec,
  SubprocessTerminalEnvironment,
} from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MediaToolConfig } from '../src/media.ts'

/** Output and exit facts one scripted process reports. */
export interface ProcessReply {
  stdout?: string | Buffer
  stderr?: string
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  /** Mark the collected stdout read as truncated at its cap. */
  stdoutLossy?: boolean
}

type Stream = 'stdout' | 'stderr'

/** A process whose streams the spec drives by hand and whose range exits on termination. */
export class ScriptedProcess implements SubprocessHandle {
  readonly stdin = undefined
  readonly stdout: PassThrough | undefined
  readonly stderr: PassThrough | undefined
  readonly control = undefined
  readonly collected: SubprocessCollectedOutputs
  readonly done: Promise<SubprocessOutcome>
  terminated = false
  private readonly written: Record<Stream, Buffer> = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  private readonly lossy: Record<Stream, boolean> = { stdout: false, stderr: false }
  private readonly outcome = Promise.withResolvers<SubprocessOutcome>()
  private readonly exit = Promise.withResolvers<boolean>()

  constructor(readonly spec: SubprocessSpawnSpec, omitPipeHandles = false, omitCollectReaders = false) {
    this.stdout = !omitPipeHandles && spec.stdio.stdout === 'pipe' ? new PassThrough() : undefined
    this.stderr = !omitPipeHandles && spec.stdio.stderr === 'pipe' ? new PassThrough() : undefined
    this.collected = {
      ...!omitCollectReaders && typeof spec.stdio.stdout === 'object' ? { stdout: this.reader('stdout') } : {},
      ...!omitCollectReaders && typeof spec.stdio.stderr === 'object' ? { stderr: this.reader('stderr') } : {},
    }
    this.done = this.outcome.promise
    spec.signal?.addEventListener('abort', () => { this.terminate() }, { once: true })
  }

  /** Write bytes to one stream; collected readers and a piped stream both see them. */
  write(stream: Stream, data: string | Buffer): void {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
    this.written[stream] = Buffer.concat([this.written[stream], buffer])
    this[stream]?.write(buffer)
  }

  /** End both streams and report the given exit facts. */
  reply(reply: ProcessReply): void {
    if (reply.stdout !== undefined) this.write('stdout', reply.stdout)
    if (reply.stderr !== undefined) this.write('stderr', reply.stderr)
    this.lossy.stdout = reply.stdoutLossy ?? false
    this.close()
    this.outcome.resolve({ exitCode: reply.exitCode === undefined ? 0 : reply.exitCode, signal: reply.signal ?? null })
    this.exit.resolve(true)
  }

  /** Destroy the piped stdout mid-stream, as a provider stream failure. */
  failStdout(error: Error): void {
    this.stdout?.destroy(error)
  }

  /** Reject the exit facts, as a provider failure after spawn. */
  fail(cause: unknown): void {
    this.outcome.reject(cause)
    this.exit.resolve(true)
    this.close()
  }

  terminate(): void {
    this.terminated = true
    this.close()
    this.outcome.resolve({ exitCode: null, signal: 'SIGTERM' })
    this.exit.resolve(true)
  }

  waitForExit(): Promise<boolean> {
    return this.exit.promise
  }

  private reader(stream: Stream): SubprocessOutputReader {
    return {
      readFrom: fromByte => ({
        text: this.written[stream].subarray(fromByte).toString(),
        nextOffset: this.written[stream].length,
        lossy: this.lossy[stream],
      }),
    }
  }

  private close(): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      const target = this[stream]
      if (target !== undefined && !target.writableEnded) target.end()
    }
  }
}

/** Subprocess runtime whose lookups and spawns the spec records and scripts. */
export class ScriptedSubprocess extends SubprocessRuntime {
  readonly lookups: Array<{ command: string; env: Readonly<Record<string, string>> | undefined }> = []
  readonly processes: ScriptedProcess[] = []
  /** Resolve each requested command to a per-command fixture path. */
  lookup: (command: string, signal?: AbortSignal) => Promise<string> = command => Promise.resolve(`/fixture/${command}`)
  /** Answer one spawned process; the default reports an immediate clean exit. */
  respond: (process: ScriptedProcess) => void | Promise<void> = (process) => { process.reply({}) }
  /** When set, `spawn` throws instead of creating a process. */
  spawnError: ((spec: SubprocessSpawnSpec) => unknown) | undefined
  /** Provider defect under test: pipe handles come back without their raw stream. */
  omitPipeHandles = false
  /** Provider defect under test: named processes' collect-mode streams come back without their readers. */
  omitCollectReaders: (spec: SubprocessSpawnSpec) => boolean = () => false

  override resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
    this.lookups.push({ command, env })
    return this.lookup(command, signal)
  }

  override terminalEnvironment(): Promise<SubprocessTerminalEnvironment> {
    return Promise.resolve({ platform: 'posix' })
  }

  override spawn(spec: SubprocessSpawnSpec): ScriptedProcess {
    spec.signal?.throwIfAborted()
    const failure = this.spawnError?.(spec)
    if (failure !== undefined) throw failure
    const process = new ScriptedProcess(spec, this.omitPipeHandles, this.omitCollectReaders(spec))
    this.processes.push(process)
    queueMicrotask(() => { void this.respond(process) })
    return process
  }

  override spawnTerminal(): Promise<never> {
    throw new Error('the media tools never allocate a terminal')
  }
}

/** The routed-model catalogue the fixture mounts for the image-capable-route gate. */
export const FIXTURE_MODELS: LlmModelInfo[] = [
  { provider: 'visual', id: 'vision-model', name: 'Vision', inputModalities: ['text', 'image'] },
  { provider: 'visual', id: 'text-model', name: 'Text', inputModalities: ['text'] },
  { provider: 'visual', id: 'legacy-model', name: 'Legacy' },
]

/** Exact-route fake adapter; `stream` is unreachable in these specs. */
export class FixtureAdapter extends LlmAdapter {
  constructor(
    private readonly models: LlmModelInfo[],
    private readonly resolvedModels: LlmModelInfo[] = models,
  ) {
    super()
  }

  override listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.models)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const resolved = this.resolvedModels.find(candidate => candidate.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: resolved?.name ?? model,
      ...resolved?.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] },
    })
  }

  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('media tool specs never stream')
  }
}

/** Options for {@link mountMediaFixture}. */
export interface MediaFixtureOptions {
  toolFs?: ToolFs.Config
  models?: LlmModelInfo[]
  resolvedModels?: LlmModelInfo[]
  attachments?: boolean
  llm?: boolean
  /** `'scripted'` (default) answers spawns by hand; `'local'` runs real processes. */
  subprocess?: 'scripted' | 'local' | 'none'
}

/**
 * Mount the real file-tools composition on one fresh context.
 * @param dir - the fixture working directory `LocalFileSystem` serves.
 * @param home - the attachment store's `dshHome`.
 * @param options - service and tool configuration switches.
 * @returns the mounted context.
 */
export async function mountMediaFixture(dir: string, home: string, options: MediaFixtureOptions = {}): Promise<Context> {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(FsPolicy)
  if (options.attachments !== false) {
    await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  }
  if (options.subprocess !== 'none') {
    await ctx.plugin(options.subprocess === 'local' ? LocalSubprocessRuntime : ScriptedSubprocess)
  }
  if (options.llm !== false) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['visual'], new FixtureAdapter(options.models ?? FIXTURE_MODELS, options.resolvedModels))
  }
  await ctx.plugin(ToolFs, options.toolFs ?? {})
  return ctx
}

/**
 * Build one temporary working directory and attachment home pair.
 * @returns the pair's paths plus a disposer that removes both.
 */
export async function makeMediaDirs(prefix: string): Promise<{ dir: string; home: string; dispose: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), `${prefix}-`))
  const home = await mkdtemp(join(tmpdir(), `${prefix}-home-`))
  return {
    dir,
    home,
    dispose: () => Promise.all([
      rm(dir, { recursive: true, force: true }),
      rm(home, { recursive: true, force: true }),
    ]).then(() => undefined),
  }
}

/** A fake calling agent pinned to one routed provider/model. */
export function agentOn(model: string | undefined, cwd: string, provider = 'visual', messages: readonly Message[] = []): object {
  return {
    options: {},
    session: {
      header: { cwd },
      requestHeader: () => (model === undefined ? undefined : { config: { provider, model } }),
      deriveMessages: () => [...messages],
      append: () => undefined,
    },
  }
}

let callCounter = 0

/** Call one tool through the real execution pipeline. */
export function callTool(
  ctx: Context,
  name: string,
  args: unknown,
  agent?: object,
  signal: AbortSignal = new AbortController().signal,
) {
  const execute = name === RUN_CODE_NAME ? executeModelToolFixture : executeToolFixture
  return execute(ctx, {
    signal,
    callId: brandString<ToolCallId>(`media-call-${++callCounter}`),
    name,
    arguments: args,
    ...agent ? { agent: agent as never } : {},
  })
}

/**
 * Join the text blocks of one tool result.
 * @param result - the pipeline result carrying `content` blocks.
 * @returns the concatenated text.
 */
export function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}

/**
 * Assert one execution mode under the real pipeline.
 * @param ctx - the mounted context.
 * @param name - the tool name.
 * @returns the pipeline's execution-mode verdict.
 */
export function executionMode(ctx: Context, name: string, args: unknown): { kind: string } {
  const pipeline = new ToolExecutionPipeline(ctx, { get: (tool, scope) => ctx.tools.get(tool, scope) })
  return pipeline.executionMode({
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>(`media-mode-${++callCounter}`),
    name,
    arguments: args,
  })
}

/** Resolved media knobs with the plugin defaults the specs do not vary. */
export function mediaConfig(overrides: Partial<MediaToolConfig> = {}): MediaToolConfig {
  return {
    ffmpegPath: 'ffmpeg',
    ffprobePath: 'ffprobe',
    videoFrames: 3,
    videoMaxFrames: 8,
    videoFrameMaxEdge: 768,
    videoFrameMaxBytes: 4194304,
    audioTranscribeCommand: undefined,
    audioTranscribeArgs: ['{input}'],
    audioTranscriptMaxBytes: 262144,
    mediaProbeMaxBytes: 1048576,
    mediaStderrMaxBytes: 65536,
    mediaTimeoutMs: 60000,
    mediaGraceMs: 3000,
    ...overrides,
  }
}

/** One ffprobe-shaped JSON document, `null` fields omitted like a real probe. */
export function probeJson(document: Record<string, unknown>): string {
  return JSON.stringify(document)
}

/** Whether this host carries ffmpeg and ffprobe, so the real-media cases run. */
export const realMediaTools = ((): boolean => {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    try {
      execFileSync(tool, ['-version'], { stdio: 'ignore' })
    } catch (missing) {
      // Real-media cases skip on hosts without the tools; the scripted cases carry the coverage gate.
      console.warn(`media specs: skipping real-media cases, ${tool} is unavailable`, missing)
      return false
    }
  }
  return true
})()
