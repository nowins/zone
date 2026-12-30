# 音频真实输出验收

本专题是 [产品路线图 Phase 3](product-roadmap.md#phase-3音频可靠性) 的可执行验收设计。**2026-12-30 已完成三次真实 Windows 原生数字音频首轮采样，证明部分播放行为；严格全程连续性门禁未通过，Phase 3 未验收。** 播放进度、频谱、状态、SQLite 和协议 Range 请求不能代替实际输出。

## 现有实现与工具

- 沿用 [原生播放与视觉边界](playback-visuals.md)。`src-tauri/playback` 是与 Tauri 解耦的播放核心；`decode.rs` 与 `tests.rs` 已有 PCM 样本、解码格式、MP4 编辑及定位测试；`windows.rs`、`player.rs` 和 `timing.rs` 管理 WASAPI 共享模式设备输出、通知和播放时钟。现有硬件专项测试不能替代独立采样。
- 复用 `tests/run-native-artifact.mjs`、隔离 CI 身份/数据库、发布包 SHA256、测试进程身份校验、资源限制、实际用户入口和截图。音频测试工具独立于产品 Rust/Tauri，不把采集接口、业务 IPC 或新的播放框架放入正式产品。
- Windows 优先使用微软官方 [Application Loopback](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/) 的 [源码样例](https://github.com/microsoft/Windows-classic-samples/tree/main/Samples/ApplicationLoopback)（采用时固定源版本并保留许可证）。该 API 支持从指定进程树捕获音频，不依赖指定端点，要求 Windows build 20348 或更高。WT01 实际核对：OS build 26200、SDK 26100/28000、`audioclientactivationparams.h`、MSVC 14.52.37025 均存在；FFmpeg 8.1.1、FFprobe、Python NumPy/SciPy/soundfile 可用。独立 QA 工具已完成进程级实际 float32 捕获；主分支整合候选将工具保留在 `tests/native/audio/` 测试目录，生产播放核心无采集入口。
- 不采用全系统回环、DirectShow 系统混音、Stereo Mix 或麦克风。FFmpeg 当前系统设备列表不能提供明确的目标进程隔离采集，因此 FFmpeg 仅用于测试夹具和独立解码参照。

## 安全与采集边界

仅允许 `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`；核对准确的本次独立 Zone EXE、SHA、PID、进程创建时间及其私有 WebView 渲染后代。只测试受控合成声音。若浏览器音频实际由树外进程输出、PID 被替换或孤立关系无法证实，应停止并记录不可验证，不扩大采集范围。不采集其他应用或真实用户曲库。

实际发声需要安排独立短测试时段。只在隔离 Zone profile 内使用低音量，不更改操作系统音量、默认音频设备、驱动、设备属性或用户设置。沿用输入活动与资源限制；用户恢复操作或资源不足时仅停止拥有的 QA 进程。蓝牙、物理输出、设备重配、系统睡眠需要专用环境和相应授权。

微软样例默认固定 10 秒、44.1kHz 双声道 16 位 PCM。可先用于基础输出/隔离试验；完整验收按限定时长、优先验证 float32 捕获支持，不成立则明确降级。44.1kHz/16 位采集不能证明 96kHz/24 位精度，也不能证明物理音频设备的实际听感。

`IAudioCaptureClient::GetBuffer` 每包保存帧数、设备位置、QPC 时间及 bufferFlags，正确识别 SILENT、DATA_DISCONTINUITY 和 TIMESTAMP_ERROR，不静默补造缺失采样。参见 [GetBuffer](https://learn.microsoft.com/en-us/windows/desktop/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer) 与 [buffer flags](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/ne-audioclient-_audclnt_bufferflags)。采集链路异常应归为无效测试，不误判产品缺陷。进程回环是数字输出；物理端点和蓝牙 codec 等不能只凭回环结果签收。

## 2026-12-30 首轮实证与边界

同一隔离 CI Release（源码 `e2b8bbaa72d97474c5e560eaacb70f079e2c48f7`，EXE SHA256 `ebed3c4aac33a2f672b4a5c37553072212e1e866dc6222b34ee0aeb75ff76474`）进行了三次完成归属核验的 native 首段捕获，44.1kHz 双声道 float32，实际操作 Play → Seek → Next → Pause → Resume → Pause。源为确定性非音乐合成信号，独立 QA 工作区 `D:/Projects/zone-real-audio-qa`，未改正式产品、用户音量或端点。

| 本地时间／报告目录 | 完整采样帧数 | 16 个段内参考锚点最低相关／最低同声道相关 | 暂停 RMS | 严格全程判定 |
| --- | ---: | --- | ---: | --- |
| `actual-calibration-20261230-022429-964` | 1,495,431 | 0.99998767 / 0.99998715 | 0 | invalid（QPC 边界多出 76.1361ms） |
| `actual-calibration-20261230-031406-364` | 1,495,872 | 0.99998764 / 0.99998707 | 0 | invalid（QPC 边界多出 66.7019ms） |
| `actual-calibration-20261230-032004-187` | 1,496,754 | 0.99998766 / 0.99998709 | 0 | invalid（QPC 边界多出 55.2195ms） |

后两次另有约 5.205s、5.207s 的无控制动作持续播放内窗，QPC 无异常，最低内容相关分别为 0.99998793、0.99998783。三次均有参考匹配与静音证据，但不是完整无缝、延迟、掉帧或音质验收。两个测量风险单独保留：

1. 这三次 Process Loopback 的设备帧位置均恒为零，因而不能用这一字段证明连续性。微软样例仓库 [issue #319](https://github.com/microsoft/Windows-classic-samples/issues/319) 有同样实测报告，但这不是 API 保证。不能把恒零误认成数千次产品掉帧。
2. 独立 QPC 仍实际观察到四个控制边界附近的包间距异常；不能单靠时间戳判定源样本丢失、重复或真实爆音。离线合成负例证明 QPC 能识别有时间戳异常的整包缺失/重复，但正常时间戳下的重复 PCM 需要独立内容检查。原严格失败不改，段内诊断另存。

后续批次在外部独立合成声源的 Windows PowerShell 夹具处失败（`Get-FileHash` 不可用）；最小 .NET SHA256 只读加载修复已离线正反验证，但最后一次实机在 native-1 未生成完整采集及归属结束凭证前 WT01 执行器断连。恢复后确认本次自有进程均退出，正式 Shell 保护项与启动前一致；不能声称断连批次的自身最终门禁通过。外源隔离对照、兼容 HTML 四声道、全程连续性/控制边界爆音和绝对延迟、不同编解码、设备切换/蓝牙/睡眠、长时及物理输出均未完成验收。未有足够证据认定相应产品缺陷。

原始证据：上述目录位于 `D:/Projects/zone-real-audio-qa/.tmp/real-audio/`，含 `native-0.pcm`、逐包 CSV、实际操作 timeline、owner 凭证、`real-audio.json` 严格结果与单独的内窗诊断。交接与原始哈希清单见同一根下 `phase3-handoff-20261230-031833-307.md`、`phase3-final-checkpoint-20261230-0331.md` 及最后报告中的 `after-reconnect-evidence-sha.json`。原独立 QA 工作区已保存 `78550ed`。主分支整合候选保留其工具与离线反例，入口 `node tests/run-native-artifact.mjs --real-audio-calibration --manifest <隔离CI清单> --report <新报告目录>` 必须另外设置 `ZONE_REAL_AUDIO_APPROVED=isolated-synthetic-only`；仅为授权后的独立合成信号测量，不加入默认 CI，不改变系统音量或采集其他进程。离线复验与真实硬件验收分开。后续需另约短时受控连续源与独立内容边界计量；不因采集工具尚未成熟阻塞不依赖音频设备的产品改进。

## 实施与验收矩阵

| 范围 | 实际测试 | 独立验收指标 |
| --- | --- | --- |
| 3.1 解码/精度 | 同一确定性 PCM 合成信号生成各支持格式 WAV16/24、FLAC、ALAC、AAC、MP3、Opus 等；FFprobe 保存编码及布局，FFmpeg 独立解码参照。 | 对齐延迟/增益，测残差、频率、声道映射、削波、首尾和 seek 的真实 PCM 时间。带损压缩以独立解码输出作参照，不宣称 bit-perfect。原采样率解码精度另由样本测试签收。 |
| 3.2 无缝 | 从连续、非重复有识别标志的合成波形切成相邻文件；真实队列测试原生同采样率、异采样率以及兼容音路之间的转换，完整单文件为对照。 | 逐段检测采样丢失、重复、交叠和静音间隔。报告实测毫秒及采集误差；只有在能力范围内确认无漏/重复帧，才能宣称无缝，不用单次全局对齐掩盖间隙。 |
| 3.3 爆音 | 平滑合成波形实际 Play/Pause/Resume、Next、前后 seek、连续快速切换；源数据自然断点另作对照。 | 测量峰值、相邻采样跃变、短时宽频能量、削波和异常静音区间，相对于对照片段与无操作基线；识别系统采集不连续，不把它当产品爆音。 |
| 3.4 采样率/声道 | 左右不同频率和幅度编码，单声道复制、四声道兼容及 44.1/48/96k 支持路径；采集实际数字输出。 | 实际频率、幅度、左右串扰及播放时长；与可解释的下混规则比对。物理声道、高分辨率与数字回环能力边界单独标注。 |
| 3.5 输出设备 | 专用获授权物理设备/环境下，分别在播放与暂停时测试有线、蓝牙、默认切换和断开。 | 独立确认实际端点及设备事件、输出中断时长、真实恢复位置，同曲不重启或产生重叠流。物理设备另验，日常宿主不改设置。 |
| 3.6 睡眠/失效 | 仅在获授权专用环境实测睡眠唤醒、设备断开/失效。 | 记录设备事件、实际音频和恢复用时；预期睡眠静音与异常掉音区分，保持播放意图、不错误自动播放或重复结算。 |
| 3.7 损坏/极端 | 在现有资产生命周期回归基础上补实际失败输出、截断音频、解码失败、超长文件远端定位；夹具限定资源。 | 不输出垃圾爆音、不挂起或破坏持久数据，恢复按产品约定执行；真实播放位置和内存可观测。 |
| 3.8 长时 | 专用无人值守环境从 30–60 分钟测试开始，再按条件扩大，受控合成队列重复播放并周期性定位、切换。 | 滚动统计时钟漂移（ppm）、丢帧、重复帧、静音、错误、恢复与 CPU/内存趋势；有界缓存与分段证据，不无限保存原始 PCM。 |

## 首轮门禁与证据保存

1. 先用两个各自控制的合成信号验证进程树隔离，仅目标声音被捕获；实际 native 与 HTML 兼容回放均须可采，暂停期 静音可测。记录采样精度、设备、时钟、链路增益、固定延迟，至少三次重复以确定采集误差。隔离未证实不进入正式验收。
2. 离线给分析器注入已知的 10/30ms 静音、帧丢失/重复、声道互换、瞬态尖峰、时钟微小偏移；先证明分析器确实能够检出这些缺陷。
3. 同一夹具、同一环境、同一采集规格，进行旧版本与新版本真实对照。先记录受控基线误差，再固定与测试场景相符的指标及容差；用 SciPy 相关对齐、RMS/频谱、峰值和时间计量，不把源数据自然突变或采集截断误判为播放问题。先复现真实缺陷，再改最小产品逻辑；最后以实际音频和重复回归验证。
4. 原始证据保留：确切 EXE 与源码 SHA、QA 脚本和采集工具源 SHA、夹具 SHA 与编码、设备及 Windows build、采样格式、校准记录、实际操作及单调时钟、原始 PCM 与逐包元数据、独立指标 JSON。长跑采用有限片段和滚动统计；涉及物理端点的确认只有实际完成才能签收。
5. 系统设备切换、蓝牙、睡眠及长时测试安排专用环境；未获授权或缺乏物理验证条件，不将其认定为通过。解决实际缺陷是阶段目标，不先扩张 QA 工具范围。
