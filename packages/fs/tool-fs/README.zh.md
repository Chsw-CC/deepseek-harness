---
description: "面向模型的 read、read_image、read_video、read_audio、write 与 edit 工具：供组合或排查 agent 文件系统访问的用户与维护者使用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-fs

[English](README.md) | 中文

## 概述

使用 `dsh-tool-fs` 可让模型带行号读取 UTF-8 文件、读取受支持的图片、采样视频帧、读取音频元数据与转写文本、创建或原子地替换文件，执行有针对性的字面量编辑，以及应用多文件补丁。结果都有上限，失败会提供稳定错误码与恢复指令。当写入和编辑必须在成功读取后执行时，请添加 `dsh-fs-observation-policy`；省略它时，变更仍是原子的，但不受此条件约束。图片与视频帧读取需要持久附件存储和支持图片输入的路由模型；媒体工具还需要挂载子进程运行时和系统 ffmpeg/ffprobe。glob 或 grep 搜索请选择同级的发现工具包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

相对路径使用 Session 的当前工作目录。切换目录会影响后续读取和修改，但不会改变沙箱权限根目录。成功结果返回 `fs.processPath` 提供的规范化绝对路径，根调用结果元数据保留该操作发生时的路径，用于回放和导航。

在 `ctx.fs` 后端之后挂载工具，并在需要先读后写/编辑行为时挂载策略插件。模型随后获得带行号的读取、原子的写入与编辑，以及——挂载附件存储和子进程运行时后——图像、视频与音频读取；每个结果都有上限，失败携带稳定错误码与恢复指令。

### 最小组合

一个后端、策略插件，然后是工具；附件存储为可选，用于启用 `read_image` 与 `read_video`；子进程运行时（例如 `@deepseek-ai/dsh-subprocess-local`）用于启用 `read_video` 与 `read_audio`。

```yaml
- name: '@deepseek-ai/dsh-fs-local'
- name: '@deepseek-ai/dsh-fs-observation-policy'
- name: '@deepseek-ai/dsh-tool-fs'
```

策略插件是可选的：省略时，工具直接使用裸提供方（无条件写入、覆盖、编辑与补丁，无已观察状态），随发行版交付的组合就是这样运行的——[`dsh-base`](../../bundle/base/cordis.patch.yml) 中的 `fs-observation-policy` 行写着 `disabled: true`；改为 `false` 即对所有修改工具要求先读并拒绝过期版本。`read_image` 只在持久 `ctx.attachments` 服务已挂载时注册；执行时还拒绝确切模型未声明图像输入的路由，因此文本路由的持久历史不会出现图像块。`read_video` 在 `ctx.attachments` 与 `ctx.subprocess` 同时挂载时注册，并拒绝同样的路由；`read_audio` 在 `ctx.subprocess` 挂载时注册，不需要图像路由。两个媒体工具在执行时调用系统 ffmpeg/ffprobe，因此即使这些二进制不存在，它们的 schema 也会出现。

### 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `read` | `file_path`、`offset?`、`limit?` | 带行号的 UTF-8 内容与分页 footer；`offset` 从 1 开始，`limit` 默认为配置的 `readLimit`，上限也为该值 |
| `read_image` | `file_path` | 读取并持久保存 PNG/JPEG/WebP/GIF 源图；无扩展名路径（包括规范化附件对象路径）按文件签名识别格式；规范化可在下一次模型请求前缩小图片，因此模型无需先创建缩略图 |
| `read_video` | `file_path`、`frames?`、`timestamps?` | 用 ffprobe 探测容器并把帧作为 PNG 图像附加：`frames` 在整个时长上均匀取帧（默认值与上限为 `videoFrames`/`videoMaxFrames`），`timestamps` 用逐项秒数覆盖它并钳制在流末之前；每帧成为名为 `<file> frame <n>.png` 的持久附件 |
| `read_audio` | `file_path` | 用 ffprobe 探测容器并报告时长、格式、编解码器、采样率与声道数；部署配置了 `audioTranscribeCommand` 时附加转写文本 |
| `write` | `file_path`、`content` | 创建或完整替换文件；有策略插件时，覆盖要求先在未变版本上执行 `read`，创建不需要 |
| `edit` | `file_path`、`old_string`、`new_string`、`replace_all?` | 字面量替换，除非 `replace_all` 为 true 否则要求唯一匹配；有策略插件时，要求先执行 `read` 且文件未变 |
| `apply_patch` | `input`，以及可用时的沙箱提权字段 | 新增/更新/删除/移动，整份预检后顺序执行并保留已知部分效果 |

字段名使用 snake_case，与 Claude Code 和现有 harness 工具 schema 一致。`write` 和 `edit` 的路径描述要求模型先输出 `file_path`，再输出内容或替换字符串；这用于引导流式展示，不强制 JSON 成员顺序。成功返回紧凑信封——读取窗口、图像引用或 `Created file`/`Updated file` 确认——`write`/`edit` 还会派生可回放的 diff 卡片元数据供 UI 展示。

### 配置

所有键均为可选。`read`、`readImage`、`readVideo`、`readAudio`、`write` 和 `edit` 开关默认为 `true`；将开关设为 `false` 可省略对应工具及其指导文本。`applyPatch` 默认取解析后的 `edit` 值，因此保留 `edit` 的行也会提供 `apply_patch`；设为 `false` 可在 `edit` 旁去掉它，设为 `true` 可在没有 `edit` 时保留它。允许关闭全部七个工具。启用 `readImage` 或 `readVideo` 仍需要附件存储；`read_video` 的执行还要求支持图片输入的模型，媒体工具要求挂载子进程运行时和系统 ffmpeg/ffprobe。关闭对应工具时仍会校验读取上限与媒体预算。

| 键 | 默认值 | 含义 |
|---|---|---|
| `read` | `true` | 注册 `read` 及其指导文本 |
| `readImage` | `true` | 附件存储挂载时注册 `read_image` |
| `readVideo` | `true` | 附件存储和子进程运行时挂载时注册 `read_video` |
| `readAudio` | `true` | 子进程运行时挂载时注册 `read_audio` |
| `write` | `true` | 注册 `write` 及其指导文本 |
| `edit` | `true` | 注册 `edit` 及其指导文本 |
| `applyPatch` | `edit` 的值 | 注册 `apply_patch` 及其提示 |
| `readLimit` | `2000` | 一次 `read` 调用返回的默认和最大行数 |
| `readMaxLineLength` | `2000` | 每行截断前保留的字符数 |
| `readMaxBytes` | `51200` | 一次 `read` 调用所选行的字节上限；溢出时以「已达上限」footer 结束窗口 |
| `readStreamMinSize` | `10485760` | 大于等于该大小或大小未知的文件采用流式读取，而不是整体加载到内存 |
| `ffmpegPath` | `ffmpeg` | 用于抽帧的 ffmpeg 可执行文件的绝对路径或 PATH 名称 |
| `ffprobePath` | `ffprobe` | 用于媒体探测的 ffprobe 可执行文件的绝对路径或 PATH 名称 |
| `videoFrames` | `3` | 调用既不给 `frames` 也不给 `timestamps` 时 `read_video` 抽取的帧数 |
| `videoMaxFrames` | `8` | 可接受的最大 `frames` 值或 `timestamps` 项数 |
| `videoFrameMaxEdge` | `768` | 抽取帧图像的最长边；帧永远不会被放大 |
| `videoFrameMaxBytes` | `4194304` | 单帧 PNG 保留的最大字节数 |
| `audioTranscribeCommand` | 未设置 | 音频转写器的绝对路径或 PATH 名称；未设置时只返回元数据 |
| `audioTranscribeArgs` | `["{input}"]` | 转写器参数；每个 `{input}` 出现处替换为音频路径 |
| `audioTranscriptMaxBytes` | `262144` | 从转写器 stdout 保留的最大转写文本字节数 |
| `mediaProbeMaxBytes` | `1048576` | 单份 ffprobe JSON 文档保留的最大字节数 |
| `mediaStderrMaxBytes` | `65536` | 单个媒体子进程 stderr 保留的最大字节数 |
| `mediaTimeoutMs` | `60000` | 单次媒体子进程运行的墙钟预算 |
| `mediaGraceMs` | `3000` | 媒体子进程被终止后允许退出的时间 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-fs)是每个受支持字段及其 JSDoc 的穷尽式真源。

挂载 `fs-observation-policy` 且关闭 `read` 时，`write` 仍可创建文件，成功写入或编辑会记录本会话后续修改所需的版本。未观察过的已有文件仍受保护；关闭 `read` 不会放宽策略。其他文件系统读取方必须发出 `fs/observed`，已有文件才会成为已观察状态。

### 策略与沙箱行为

`read`、`read_image`、`read_video` 与 `read_audio` 的路径授权完全由 `ctx.fs` 负责；媒体类型声明和文件签名只决定 `read_image` 是否接受该后端返回的字节，媒体工具则接受 ffprobe 能解码的一切。

挂载策略插件后，`write` 与 `edit` 从 `fs/*` 意图槽位取得防护，因此未读目标或陈旧观察会以 `FS_NOT_OBSERVED` 或 `FS_STALE_VERSION` 及恢复指令失败。使用施加沙箱限制的后端（`fs-sandbox`）时，`write`/`edit` 还会公开 `sandbox_permissions` 与 `justification`；被拒绝的变更返回 `[sandbox: file access denied under <mode> mode]` 标记与同轮次升级提示，获批的重试可以在该次调用中加盖严格更宽的模式。省略 `sandbox_permissions` 或重复当前调用的生效模式时，`justification` 可以省略、为空字符串或仅含空白，且不会请求审批。不同模式仍需非空理由，升权还需审批。更弱的模式是空操作：沙箱永远不会收窄一次调用，因此变更无需审批即以生效模式执行。没有模式却提供非空理由会被拒绝。这些例外不会绕过观察检查或文件系统拒绝。理由字段提示模型使用用户当前提问的语言。

### 工具执行主机

`read`、`read_image`、`read_video`、`read_audio`、`write`、`edit` 与 `apply_patch` 声明 `host: 'bound'`。主机样式将其中某次调用绑定到非本地执行主机时，工具通过可选的 `ctx.execHosts` 服务（`@deepseek-ai/dsh-exec-host`，本包仅以类型导入的开发依赖，安装本包不会安装它）在该执行主机上执行每个文件操作，相对路径按调用目标指定的目录解析，未指定时按该执行主机的默认目录解析；不使用 `ctx.fs` 与 Session 目录。这些操作是 `@deepseek-ai/dsh-fs-exec-host` 中的 [`ExecHostFiles`](../fs-exec-host/README.zh.md)：每个操作都在文件所在机器上运行 `LocalFileSystem` 在本地运行的同一函数，因此解析、版本令牌、原子发布、字面量编辑、CRLF 保留、二进制与 UTF-8 检查以及 `FsError` 错误码完全相同；`apply_patch` 在本进程中应用 hunk，前后分别是一次加载和一次以加载版本为防护的存储。目标键是执行主机句柄与远端 realpath 以 NUL 分隔的组合，因此仍在本进程中运行的 `fs/*` 观察与意图事件不会让一个执行主机上的观察授权另一个执行主机上的变更；结果报告远端 realpath。约束与本地路径一样随每次变更传递：变更工具把 `ctx.sandboxPolicy` 为该 Session 解析出的策略作为该次变更的 `sandboxPolicy` 传入，映射到那台机器自己的工作区根（调用目标的目录，否则是该执行主机的默认目录），由执行主机在发生任何文件效果之前用自己的路径施加。`read` 与 `read_image` 不传递策略，因为没有任何模式限制读取。与本地路径一致：挂载的 `ctx.fs` 不声明约束时不解析任何模式，没有挂载 `sandboxPolicy` 服务时同样不解析。变更工具的升权方式与本地调用相同：`sandbox_permissions` 与 `justification` 在该调用于那边运行之前经本机的 `ctx.approval` 请求审批，审批提示指明执行主机以及调用运行所在的目录，并且只有该次调用的运行携带获批的模式。执行主机上的拒绝报告与本地拒绝相同的 `[sandbox: …]` 标记与升级提示。执行主机本身的失败（不可达、连接断开）为 `FS_IO_ERROR`，取消为 `FS_ABORTED`；没有 `execHosts` 服务时，非本地调用以 `HOST_UNAVAILABLE` 失败。媒体工具无论调用绑定哪台主机都通过 `ctx.subprocess` 在 Session 本机启动 ffmpeg/ffprobe 和配置的转写器，因此无法探测或抽取非本地执行主机上的文件路径；参见[已知限制](#known-limitations-and-deferred-work)。

### 失败与恢复

`apply_patch` 的语法与预检拒绝在磁盘变更前抛错，结果为 `isError: true`。`FsError` 保留文件系统错误码；`PatchToolError extends HarnessError` 携带 `PATCH_SYNTAX` 和 `PATCH_SYMLINK_SOURCE`。进入提交后，即使失败或结果不确定也返回 `isError: false` 的值，确保已知部分效果的 diff 元数据得以保留；提交期间被取消的调用与其他工具一样收到工具注册表的中止结果，已完成的变更仍可通过 Review 查看。`phase`、`cancelled`、有序 `operations` 与 `affectedPaths` 描述提交；每条操作保留索引、种类、展示路径、补丁行号、状态、诊断与已知变更。完整 `before`/`after` 文本供渲染和 PTC 使用；Session 保存渲染文本以及 `meta.diffs` 与 `meta.stopped`。新建与 `write` 一样不保存 diff；删除与移动源仅在提供方返回有界基线时保存删除 diff，并使用 `newText: ''`，因为 `FileDiff.newText` 不可为 null。

`read_image` 在存储图像前自行作出的拒绝抛出 `ImageInputError extends HarnessError`，错误码为 `ImageInputErrorCode`：`MODEL_DOES_NOT_SUPPORT_IMAGES`（切换到支持图像的模型）或 `IMAGE_UNSUPPORTED_FORMAT`（扩展名、文件签名或部署接受的媒体类型排除了该格式；转换文件）。附件存储作出的拒绝保留其 `AttachmentError` 的 `name` 与 `code`，例如 `INVALID_IMAGE`、`IMAGE_TYPE_MISMATCH` 或 `IMAGE_DIMENSION_TOO_LARGE`；对有明确补救办法的错误码，消息会写明文件与下一步，存储错误作为 `cause`。空 `file_path` 抛出 `ToolArgsError`（`INVALID_ARGS`）；缺少附件服务或无法解析模型路由时抛出 `ToolContextUnavailableError`（`TOOL_CONTEXT_UNAVAILABLE`）；文件系统失败保留其 `FsError` 错误码；存储抛出的其他失败（例如 `AbortError`、其他 `HarnessError` 或缺陷）原样传递。

`read_video` 与 `read_audio` 自行作出的拒绝抛出 `MediaError extends HarnessError`，错误码是封闭的 `MediaErrorCode`：`MEDIA_TOOL_MISSING`（安装该工具，或将部署的 `ffmpegPath`/`ffprobePath`/`audioTranscribeCommand` 指向它）、`MEDIA_TIMEOUT`（缩短输入或调高 `mediaTimeoutMs`）、`VIDEO_UNSUPPORTED_FORMAT` 与 `AUDIO_UNSUPPORTED_FORMAT`（转换文件；流属于另一工具时各自指明兄弟工具）、`VIDEO_EXTRACT_FAILED`（视频损坏或时间戳超出范围）、`AUDIO_TRANSCRIBE_FAILED`（检查部署的转写配置）。帧保存被附件存储拒绝时保留其 `AttachmentError` 错误码，有明确补救办法的沿用 `read_image` 的恢复指令；文件系统失败保留 `FsError` 错误码，空 `file_path` 抛出 `ToolArgsError`（`INVALID_ARGS`）。

失败被规范化为 `Error: <message>`，并为调用方保留结构化错误码。稳定消息包括 `ToolArgsError`（`INVALID_ARGS`）消息 `invalid arguments: file_path must be a non-empty string` 与 `invalid arguments: limit must be less than or equal to <max>`、`cannot read "<path>": not found`、`cannot read "<path>": not a regular file`，以及图像路由拒绝 `cannot read "<path>" as an image: model "<model>" does not declare image input; switch to an image-capable model to read images`。无论拒绝来自策略还是提供方，`FS_NOT_OBSERVED` 都规范化为 `cannot modify "<path>": file has not been read — read the file, then retry`；`FS_STALE_VERSION` 保留提供方原因并追加 `— re-read the file, then retry`。该次重新读取确认缺失后，`edit` 报告 `FS_NOT_FOUND` 而不会重复陈旧恢复指令，`write` 则使用防护创建。媒体拒绝以同样方式规范化，并写明工具、路径与恢复步骤，例如 `cannot read media: this deployment's ffmpeg executable "<command>" was not found; install ffmpeg or ask the operator to point the deployment at it`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释工具套件背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

工具就是执行器；策略是事件门禁。工具不注入策略服务，也不检查任何缓存——每次变更都通过 `ctx.waterfall` 向单一意图槽位请求防护，每个操作只在成功后发出 `fs/observed`。读取恰好执行一次提供方 `stat`（类型与大小路由加观察到的版本）；`write` 与 `edit` 一次也不执行，因为防护来自意图槽位，提供方在锁内重新检查。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config`、工具组合、`read_image`/`read_video` 附件门禁 |
| [`src/read.ts`](src/read.ts) | `read` 执行器：一次 stat、流式决策、窗口构建、观察 |
| [`src/read-image.ts`](src/read-image.ts) | `read_image` 执行器：路由与媒体类型门禁、有界字节、附件保存 |
| [`src/read-video.ts`](src/read-video.ts) | `read_video` 执行器：路由与附件门禁、ffprobe 探测、抽帧与附件保存 |
| [`src/read-audio.ts`](src/read-audio.ts) | `read_audio` 执行器：ffprobe 探测与可选的配置化转写 |
| [`src/media.ts`](src/media.ts) | 媒体子进程粘合：可执行文件解析、探测、抽帧、转写、预算 |
| [`src/media-error.ts`](src/media-error.ts) | `MediaError` 及媒体工具自行拒绝时使用的封闭错误码 |
| [`src/image-error.ts`](src/image-error.ts) | `ImageInputError` 及 `read_image` 自行拒绝时使用的封闭错误码 |
| [`src/write.ts`](src/write.ts) | `write` 执行器：意图 waterfall、原子写入、观察 |
| [`src/apply-patch.ts`](src/apply-patch.ts)、[`apply-patch-output.ts`](src/apply-patch-output.ts) | `apply_patch` 注册、严格提交值与精简诊断 |
| [`src/apply-patch-presentation.ts`](src/apply-patch-presentation.ts) | 纯调用预览与已知结果 diff |
| [`src/edit.ts`](src/edit.ts) | `edit` 执行器：意图 waterfall、字面量编辑、观察 |
| [`src/patch/index.ts`](src/patch/index.ts)、[`types.ts`](src/patch/types.ts) | 内部 `executePatch` 入口与可序列化的逐操作报告 |
| [`src/patch/plan.ts`](src/patch/plan.ts) | 解析补丁并按 Session 工作目录解析路径；保留共享规范化目标的有序操作 |
| [`src/patch/preflight.ts`](src/patch/preflight.ts) | 模拟前序成功操作，在任何写入前收集观察、类型、文本与 hunk 失败 |
| [`src/patch/execute.ts`](src/patch/execute.ts) | 重新获取防护、顺序提交、记录实际效果并判断不确定失败 |
| [`src/read-render.ts`](src/read-render.ts) | 不依赖 Cordis 的窗口构建与信封格式化 |
| [`src/sandbox.ts`](src/sandbox.ts) | 各变更工具共享的升权 API：策略解析与拒绝标记映射 |
| [`src/error.ts`](src/error.ts) | 防护变更失败的稳定模型侧诊断 |
| [`src/mutation-result.ts`](src/mutation-result.ts) | 成功变更的观察记录与规范化结果路径 |
| [`src/exec-host.ts`](src/exec-host.ts) | 逐调用文件选择：本地使用 `ctx.fs`，否则使用目标执行主机的文件 |

### 各工具流程

六个工具共享同一种流程形态：用调用会话的 cwd 解析路径、运行适用的门禁、执行各自的提供方工作，并且只在成功后发出 `fs/observed`。`read`、`read_image`、`read_video` 与 `read_audio` 为类型与大小路由付出一次 `stat`；`write` 与 `edit` 不执行 stat，因为防护来自意图槽位，提供方失败以类型化 `FsError` 结果呈现。各工具执行器位于 `src/read.ts`、`src/read-image.ts`、`src/read-video.ts`、`src/read-audio.ts`、`src/write.ts` 与 `src/edit.ts`。`read_video` 在路由与附件门禁之后解析媒体可执行文件、用 ffprobe 探测容器，再通过 ffmpeg 把每帧抽取为有界 PNG 附件；`read_audio` 解析可执行文件、探测，然后运行配置的转写器。每个媒体子进程都在配置的超时、宽限与捕获预算下运行（`src/media.ts`），失败映射到封闭的 `MediaError` 错误码（`src/media-error.ts`）。

内部补丁执行器接收原始补丁和已解析的沙箱策略。它建立有序计划，针对模拟状态预检全部操作，再通过 `writeText`、`patchText`、`deleteFile` 或一次 `moveFile` 调用提交。被预检拒绝的操作不产生模拟效果，任何拒绝都会阻止全部写入。沙箱围栏不参与模拟：与 `write`、`edit` 一样由提供方在每次提交时判断，被拒绝的操作使补丁停止并保留之前的操作。语法报告携带解析器失败；预检报告列出被拒绝的操作；提交报告为每个操作保留 `completed`、`failed`、`unknown` 或 `skipped` 状态及已知的 LF 文本变化。未解析的路径保留补丁原始写法；已解析的路径使用提供方显示路径。编程错误使调用拒绝。

### 观察与并发

`fs/observed` 在操作成功之后通过普通 `ctx.emit` 发出；监听器的约定是同步且只有副作用的记录器，因此异步或可能失败的观察不属于该事件。`read` 允许并发调度，因为它唯一改变状态的操作是同步记录版本；稍后的 `write` 或 `edit` 会在目标锁内重新检查版本，因此记录器竞态会安全地失败，两个变更工具仍保持互斥。

补丁预检读取从不发出 `fs/observed`。对目标的首次预检操作分发意图；同一目标的后续操作使用模拟状态。每次提交重新分发意图以取得当前防护。新增与更新记录存在，删除记录缺失，移动记录目标存在，且仅在源删除成功后记录源缺失；部分移动为 `failed`，只包含目标变化。移动源基线由 `moveFile` 在锁内返回。

变更以 `FS_IO_ERROR` 拒绝后，执行器使用新的 `stat` 比较每个受影响目标的版本。全部未变表示已知失败；任何目标已变或比较失败均为 `unknown`，不记录观察或变化。`FS_ABORTED` 一律为 `unknown`：被取消的远端请求在提供方可能仍在写入时就已拒绝。执行在首个失败或未知提交后停止，或在信号已取消的操作开始前停止。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从工具逐步进入它们所组合的约定、后端与策略。

- [文件系统子系统](../../../docs/subsystems/filesystem.zh.md)——穷尽式提供方约定、策略事件与错误分类体系。
- [dsh-fs](../fs/README.zh.md)——这些工具消费的 `ctx.fs` 约定。
- [fs-local](../fs-local/README.zh.md)——这些工具运行于其上的宿主文件系统后端。
- [fs-sandbox](../fs-sandbox/README.zh.md)——添加升权字段的沙箱强制后端。
- [fs-observation-policy](../fs-observation-policy/README.zh.md)——通过 `fs/*` 事件防护变更的策略插件。
- [生成工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-fs)——本包注册的穷尽式 schema。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到的内容

每个使用指引段落都是该工具的 `guidance`，因此会在每个可以调用该工具的作用域中渲染，包括通过 `run_code` 暴露的 PTC 能力。直接施加于 agent 的限制，或从 descriptor 恢复的历史 subagent 过滤器，会隐藏工具及其段落。插件配置启用 edit 时，write 段落推荐 edit。write/edit 中的先读后改句子描述观察策略，并非要求调用名为 `read` 的工具。隐藏 `read` 时仍保留这些句子：策略继续保护修改操作，其他产生观察记录的操作（例如 `str_replace_editor` 的 `command: view`）也能建立同一文件观察记录。工具可见性不会禁用该前置条件。

##### Read 指导

```markdown
Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files. Use offset and limit to read a line range or continue a large file.
```

##### Write 指导

```markdown
Read an existing file before overwriting it with write and prefer edit for targeted changes.
```

##### Edit 指导

```markdown
Read a file before editing it unless you just created or edited it in this session.
```

#### Token 影响

使用指引成本取决于 Agent 可以调用的工具和该插件的跨工具推荐；限制会移除受限工具的段。

#### KV Cache 影响

已注册的工具、插件作用域、限制和使用指引文本不变时，前缀保持稳定；限制会移除被限制工具的段落。插件生命周期变化可能从首个变化的段落开始使复用失效。

### 工具 schema

#### 模型看到的内容

模型会看到已生成的 [`read`、`read_audio`、`read_image`、`read_video`、`write` 和 `edit` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-fs)，参数使用 snake_case。图片与视频工具只在持久附件存储已挂载时出现（视频工具还需要子进程运行时），`read_audio` 只在子进程运行时挂载时出现；这些 schema 本身与路由无关，严格图像门禁在执行时拒绝。作用域工具限制可以为某个 agent 移除任一定义。

#### Token 影响

该工具视图中的每个请求都支付固定 schema 成本。

#### KV Cache 影响

只要可见工具定义和顺序不变，前缀就保持稳定。注册生命周期或作用域限制可能从首个变化的 schema token 开始使复用失效。

### 读取结果

#### 模型看到的内容

成功读取结果精确为 `<path><resolvedPath></path>`、换行、`<type>file</type>`、换行、`<content>`、形如 `<lineNumber>: <text>` 的编号行、一个空行、一条 footer 和 `</content>`。footer 精确为 `(Output capped. Showing lines <start>-<end>. Use offset=<next> to continue.)`、`(Showing lines <start>-<end> of <total>. Use offset=<next> to continue.)` 或 `(End of file - total <total> lines)`。长行结尾精确为 `... (line truncated to <max> chars)`。读取缺失目标仍返回 `FS_NOT_FOUND`，但会为调用会话记录确认缺失；外部删除的文件被重新读取后，重试的 `write` 可以通过提供方的不替换防护安全地重新创建该文件。

#### Token 影响

读取输出受 `readLimit`、`readMaxLineLength` 与 `readMaxBytes` 限制；保留的调用与结果会反复发送，直到上下文压缩（compaction）。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 图像读取结果

#### 模型看到的内容

成功的 `read_image` 返回 `<path><resolvedPath></path>`、`<type>image</type>` 和写明媒体类型、规范化尺寸与字节数的 `<content>` 信封，随后是作为原生图像块的图像本身。结果会随持久引用写入会话日志，然后才进入下一次模型请求。

#### Token 影响

图像在之后每次请求中都会计费，直到压缩。每次调用都独立受附件存储的 `maxImageBytes`/`maxImagePixels`/`maxImageDimension` 约束；重复成功调用会在历史中累积，内容寻址只去重存储的字节，不去重每次请求的 token 成本。

#### KV Cache 影响

仅追加；新可见内容跟在可复用请求前缀之后，不会使既有 KV 缓存条目失效。

### 视频读取结果

#### 模型看到的内容

成功的 `read_video` 返回 `<path><resolvedPath></path>`、`<type>video</type>`，以及写明时长、尺寸、编解码器和每帧时间戳的 `<content>` 信封，随后是每帧一个 PNG 图像块。每帧在下一次模型请求前提交为名为 `<file> frame <n>.png` 的持久附件，结果随持久引用写入会话日志。

#### Token 影响

每一帧在之后每次请求中都会计费，直到压缩。单次调用受 `videoFrames`/`videoMaxFrames`、`videoFrameMaxBytes` 与 `videoFrameMaxEdge` 约束；重复成功调用会在历史中累积，内容寻址只去重存储的字节，不去重每次请求的 token 成本。

#### KV Cache 影响

仅追加；新可见内容跟在可复用请求前缀之后，不会使既有 KV 缓存条目失效。

### 音频读取结果

#### 模型看到的内容

成功的 `read_audio` 返回 `<path><resolvedPath></path>`、`<type>audio</type>`，以及写明时长、采样率、声道数和编解码器的 `<content>` 信封，随后是转写文本；转写为空时为 `transcript: (empty)`，部署未配置转写器时为 `transcript: unavailable (this deployment does not transcribe audio)`。在部署上限处截断的转写带有截断注记。结果纯文本，不写入图像块。

#### Token 影响

转写文本保留到上下文压缩，且受 `audioTranscriptMaxBytes` 约束；截断的转写在值上标记 `transcriptLossy`，并在信封中给出截断注记。

#### KV Cache 影响

仅追加；新可见内容跟在可复用请求前缀之后，不会使既有 KV 缓存条目失效。

### 写入与编辑结果

#### 模型看到的内容

写入精确返回五行包络：`<path><resolvedPath></path>`、`<type>file</type>`、`<content>`、`Created file` 或 `Updated file`，以及 `</content>`。编辑精确返回 `The file <resolvedPath> has been updated successfully.`；对于 `replace_all`，精确返回 `The file <resolvedPath> has been updated. All occurrences were successfully replaced.`。完整写入或替换文本仍保留在 assistant 工具调用参数中。

#### Token 影响

成功文本很少，但大型变更参数和所有结果会反复发送，直到上下文压缩。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 工具错误

#### 模型看到的内容

失败会规范化为 `Error: <message>`。本包稳定的校验消息是带 `invalid arguments: ` 前缀的 `ToolArgsError`（`INVALID_ARGS`）消息：`file_path must be a non-empty string`、`limit must be less than or equal to <max>`、`old_string must be a non-empty string` 与 `old_string and new_string must differ`。稳定的读取消息是 `cannot read "<path>": not found`、`cannot read "<path>": not a regular file`、`offset <offset> is out of range for "<path>" (<total> lines)`、`cannot read "<path>": the <ext> extension does not declare a supported image format; read_image accepts PNG/JPEG/WebP/GIF files, including extension-less files in those formats`、`cannot read "<path>": the file content is not a supported image format; read_image accepts PNG/JPEG/WebP/GIF`、`cannot read "<path>": the bytes do not decode as a supported PNG/JPEG/WebP/GIF image; the file may be truncated or corrupt`、`cannot read "<path>" as an image: model "<model>" does not declare image input; switch to an image-capable model to read images`，以及类型不匹配的修复消息 `cannot read "<path>": the <ext> extension declares <type>, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats`（无扩展名路径的不匹配报告 `cannot read "<path>": the file signature claims <type>, but the bytes decode as a different image format; the file may be corrupt`）。16-bit 转换失败会报告 `cannot read "<path>": the 16-bit PNG could not be converted to the normalized 8-bit sRGB form; convert it to an 8-bit PNG/JPEG/WebP and retry`。媒体工具把自己的拒绝规范化为 `MediaError`，封闭错误码为 `MEDIA_TOOL_MISSING`、`MEDIA_TIMEOUT`、`VIDEO_UNSUPPORTED_FORMAT`、`VIDEO_EXTRACT_FAILED`、`AUDIO_UNSUPPORTED_FORMAT` 与 `AUDIO_TRANSCRIBE_FAILED`。提供方和策略模板在各自包的 README 中逐字列出。模型侧错误包装把所有 `FS_NOT_OBSERVED` 来源规范化为 `cannot modify "<path>": file has not been read — read the file, then retry`；`FS_STALE_VERSION` 保留提供方原因并追加 `— re-read the file, then retry`。两者都保留结构化错误码和原始原因。该次重新读取确认缺失后，`edit` 会报告 `FS_NOT_FOUND`，而不会重复陈旧恢复指令；`write` 则使用带防护的创建。

#### Token 影响

只有失败调用会添加这些保留 token。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 应用补丁

#### 模型看到的内容

`apply_patch` schema 要求一个 `input` 字符串，包含 `*** Begin Patch` / `*** End Patch`、Add/Update/Delete 文件头、可选 Move to，以及上下文/新增/删除 hunk 行。路径相对于 Session 工作目录。有围栏后端追加与 write/edit 相同的提权字段。成功行按 A/M/D 分组，完成的移动显示 `M <destination>`，与 Codex rust-v0.158.0 一致。空补丁显示 `Success. No operations in patch.`。停止的补丁只包含适用的 Completed、Failed、Outcome unknown 与 Not executed 小节；结果不确定时以重读建议结束。语法错误保留解析器消息。

##### 系统提示

```markdown
Prefer apply_patch over separate edit calls for changes across files or separated regions. Give every hunk enough surrounding context lines to match one place in the current file. The whole patch is checked first (syntax, hunk matching, missing files) and a rejected patch changes nothing; once applying starts, operations run in order, stop at the first failure, and are not rolled back, so re-read affected files before retrying when needed.
```

##### 结果示例

```markdown
Success. Updated the following files:
A src/new.ts
M src/a.ts
D src/obsolete.ts

Patch stopped after 1 of 3 operations.
Completed:
M src/a.ts
Failed:
- operation 2 (move src/b.ts -> src/c.ts, patch line 6): source removal denied
  destination src/c.ts was written; source src/b.ts remains
Not executed:
- operation 3 (add src/d.ts)

Patch rejected before any change (1 problems):
- operation 1 (update src/a.ts, patch line 2): cannot patch "src/a.ts": hunk at patch line 3 (oldLines) does not match — const old = 1
```

#### Token 影响

默认工具集在首轮请求新增一份补丁工具 schema 与三句提示。提交输出随操作数量与诊断增长，不随文件大小增长。

#### KV Cache 影响

可见工具不变时保持稳定；调用和结果文本追加到历史。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明工具套件何时不合适，或何时需要特别的运维注意。它们是当前包约束，不是通用文件系统对比或任务积压。

- **补丁提交不回滚**——后续失败后，先前成功操作和已发布的移动目标仍保留在磁盘上，`unknown` 结果要求重读受影响文件后再重试。
- **未交付面向模型的目录列表工具**：`ctx.fs.listDir` 服务于 skill（技能）发现等提供方代码，同级 `dsh-tool-fs-search` 包则提供基于 ripgrep 的 `glob` 与 `grep`，而不是扩展文件系统 seam。
- **`read` 只处理 UTF-8 文本文件**：图像使用独立的 `read_image` 工具，视频帧用 `read_video`，音频元数据与转写用 `read_audio`；PDF 仍延期处理。目录目标为 `FS_NOT_REGULAR_FILE`。
- **媒体类型按扩展名声明**：扩展名选择声明类型，附件存储的魔数校验保持权威；扩展名错误但格式正确的图像会得到改名修复提示，而不是被嗅探接受。只有没有扩展名的路径按文件签名识别格式。
- **对象路径重新走源准入**：对规范化附件对象调用 `read_image` 会把其字节作为新来源重新准入，因此把 `maxImageBytes`/`maxMessageImageBytes` 配置得低于规范化图片字节预算的部署可能拒绝 `ctx.attachments.readImage` 仍可读取的对象路径；默认配置下规范化预算（4 MiB）远低于源上限（50 MiB）。
- **内嵌图像预览依赖 UI 组合**：工具结果卡片经由浏览器的 `tool.call.images` 槽位渲染图像，由附件呈现插件填充；未组合该插件的 UI 改为显示结果的信封文本。
- **没有附件区域工具**：agent 在拥有文件系统路径时可以通过其他可用工具裁剪图片；没有路径的粘贴或拖入图片无法按更高分辨率重新读取。
- **远端操作在多次运行之间不加锁**：版本防护在执行主机上紧邻发布前检查，但检查与重命名之间该执行主机上的其他写入方不会被发现；`apply_patch` 的更新或移动在加载与存储之间文件发生变化时会以 `FS_STALE_VERSION` 失败。每个操作至少一次往返，因此一个补丁每个文件需要多次往返。文本或字节超出连接消息上限的文件以 `FS_TOO_LARGE` 失败，且不展开 `~`。
- **媒体工具运行在 Session 本机**：`read_video` 与 `read_audio` 通过 `ctx.subprocess` 在本地启动 ffmpeg/ffprobe 和转写器，因此无法探测或抽取绑定到非本地执行主机的调用所指的文件；Session 本机必须装有这些二进制，或将 `ffmpegPath`/`ffprobePath`/`audioTranscribeCommand` 指向它们，否则执行以 `MEDIA_TOOL_MISSING` 失败。
- **视频帧走图像通道**：与 `read_image` 一样，`read_video` 需要持久附件存储和支持图片输入的路由模型，文本路由无法采样视频；`read_audio` 返回文本，可在任意路由工作。
- **转写依赖部署配置**：部署设置 `audioTranscribeCommand` 之前，`read_audio` 只返回元数据；转写文本在 `audioTranscriptMaxBytes` 处截断，并在信封中标注截断。
- **没有超时接口**：`read`/`write`/`edit` 不接受超时参数，也不声明超时预算；取消只通过 `exec.signal` 传递（见[提供方理由](../README.zh.md)）。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
