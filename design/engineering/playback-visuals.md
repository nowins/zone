# 播放、音频分析与正在播放视觉

本文由根目录 [AGENTS.md](../../AGENTS.md) 按任务索引引用。文中的行为与安全边界适用于相关改动；标为当前实现的参数用于定位，可在验证后调整。代码路径均相对于仓库根目录。

## 播放控制边界

- 本地音乐支持 `mp3`、`flac`、`m4a`、`aac`、`wav`、`ogg`，事实源是 `src-tauri/src/library.rs` 的 `is_supported_audio`；增加格式时同步扫描、协议 MIME 与解码验证。
- Windows 主窗口的本地音乐优先走 `src-tauri/playback`。宿主通过曲目 ID 查找未标记缺失的登记文件并校验支持的格式。原生只接管支持的单／双声道，无法打开、设备重建失败或播放异常时从最近位置切换到兼容路径。播客和其他平台沿用唯一的主 `<audio>`。切换时必须先停止旧输出。连续两首原生音乐切换时，下一次加载可携带上一音源的会话标识。宿主在检查上一会话、查询曲目和打开解码器期间只接受一个加载请求，重叠请求不能替换已确认的音源。页面重载使未完成的请求失效。宿主核对标识、关闭旧输出后才加载新曲，不跨网页往返等待。切换到主元素仍须等待原生关闭确认，受阻的交接先复核实际持有的音源。反向切换时清除元素音源并挂起旧 Web Audio 图。
- 原生路径直接流式解码 ALAC。兼容路径的 M4A 中的 ALAC 经 `audio_transcode.rs` 在后台转换为无损 PCM32 WAV，再由同一 `zone-audio` 协议提供 Range 与 CORS。缓存按原文件路径、长度和修改时间区分，不改写媒体源文件；当前支持最高 192 kHz 的单/双声道，源文件上限 512 MiB、输出上限 1 GiB、转换时限 60 秒，缓存总量上限 2 GiB。超过边界或损坏文件明确失败，不跳过损坏数据生成成功缓存。
- `src/hooks/usePlaybackControls.ts` 拥有播放尝试与 transport ref；`audioPlayAttemptRef` 仅由 `beginPlayAttempt` 递增，`runPlayAttempt` 统一处理原生和元素播放成功/失败，避免旧请求回调覆盖新音源状态。
- 音乐启动恢复只选中曲目并保持暂停。显式播放、切歌与自然续播才建立播放意图。仅当前音源、当前代次的播放成功后创建收听会话并更新历史，续播沿用会话，失败或过期请求不得记账。SmartDJ 启动恢复只恢复队列和推荐会话，不抢占播客。音乐位置写入 `zone.sqlite` 已有的 `music_playback_state.position_ms`，播放中每 5 秒及状态变化后保存；元数据就绪后恢复位置，超出实际时长或已接近结尾时从头开始。
- 主音频的位置经 `usePlaybackPosition` 提供给正在显示的进度条、quickplay 继续播放磁贴及正在播放视图。它只分发真实位置，不另设时钟。普通音乐窗口隐藏时，界面暂停接收位置通知。恢复显示后直接读取最新值，不回放中间事件。播放控制、系统媒体和保存仍使用实时位置。常规音乐窗口不因时间更新重渲染整个 App，播客和迷你播放器保持原订阅。键盘跳转读取最新位置，系统媒体时间线保留一秒节流，暂停时连续跳转合并保存。
- Rust 后台线程负责启动补偿和扫描后的特征任务。普通播放不向 WebView 传送整库向量。`usePlaybackControls` 在用户启动 SmartDJ 或恢复有效会话时读取向量，读取失败时保留元数据推荐。新播放意图或停止会话使旧读取失效。补队列复用单次评分，逐轮重算近期约束和惩罚，保留完整候选与中文并列排序。
- `usePodcastPlayback.ts` 通过 `podcastTransport.ts` 暴露产品状态与语义方法。播客自然结束委托 `handleEpisodeEnded`，待播消费以对应音源实际开始为准；守卫统一复用 `src/utils/playbackTransport.ts`。
- Web Audio 图由 `useAudioEngine.ts` 持有，通过 `AudioEngineHandle` 接入播放控制。跨 hook 共享 ref/state 只创建一次，沿 App 的单向传参和 late-bound ref 接线；修改组合关系先读 [架构地图](architecture.md)。

## 可复用播放核心

- `zone_playback::session` 实现独立于窗口和数据库的本地播放策略。保留原队列和实际随机顺序，按用户下一首、上一首、自然结束分别处理边界。只有确认输出后才创建收听会话并更新最近 24 首，按音频消费进度累计时长，跳转只改变时钟基线。结算由宿主写入原有统计表。Windows 运行 `node scripts/qa/session.mjs` 通过现有 TypeScript 兼容实现生成操作轨迹，逐步核对 Rust 的选曲、边界与随机顺序。

- `src-tauri/playback` 是可独立依赖的 Rust 库 `zone-playback`，默认只依赖 Symphonia 和 Windows API。Windows 按需启用 `transport` 特性复用完整会话控制，额外使用现有的 Serde 和 Tokio。宿主提供受控的 `Storage` 实现、事件和界面订阅，按顺序向同一个 `Player` 提交 `Command`，同时核对音源代次 `key` 和命令序号 `revision`。回复与事件回调在音频线程上执行，只能向宿主投递消息，不能等待 UI、访问数据库或计算频谱。
- `Stream` 按包读取原采样率浮点 PCM，单声道双路复制，多声道留给兼容路径。ALAC 以解码器的实际配置为准，避免容器字段截断高采样率。单轨 AAC/M4A 的连续等速编辑按实际起点和有效长度播放，复杂编辑转兼容路径。裸 AAC 的初始时长为码率估算，播放中按已解出的帧数补足，到达文件尾后按实际有效帧数校正。定位超过估值时先验证目标帧，避免把偏短的估计当成曲终。跳转先回退预解码，再按样本定位。Windows 输出使用共享模式 WASAPI 事件，位置来自已提交帧数扣除尚未消费的帧数。暂停释放输出，换设备从上次播放位置重建，读完后等待设备缓冲排空。输出线程不依赖前端帧率。
- `src/hooks/nativePlayback.ts` 串行提交播放命令。音乐库恢复成功后，原生播放会话管理队列、切歌、结束、历史和结算。连接标识 `lease` 可跨多首歌，只有控制方的切歌或兼容回退事件能更换音源 `key`。React 重新绑定当前音源，不能再加载、播放或结算一次。SmartDJ 的推荐与补队列、播客与兼容播放仍由界面负责。原生转兼容前先关闭原生输出，正在收听的曲目沿用收听 ID。仅逐帧歌词在相邻通知间短时插值，持久化和统计使用设备时钟。
- 独立库的 `Snapshot.timing` 提供每个音源固定大小的渲染统计。按帧记录实际端点容量、正常补帧时的最少剩余帧；按微秒记录等待、补帧间隔、读取媒体包（含解复用）、解码、填充和启动的最大耗时，并保留上一次耗尽前的等待与间隔。首次填充、暂停与正常排空不计为欠载。设备线程不写日志，普通前端位置通知不携带这些字段。调度耗时可能包含线程被抢占的时间，最大值不等于欠载归因。
- Windows 默认输出变更通知由音频线程在本次 [WinRT 初始化](https://learn.microsoft.com/en-us/windows/win32/api/roapi/nf-roapi-roinitialize) 期间持有。每个播放器单独取得 [MediaDevice 工厂接口](https://learn.microsoft.com/en-us/windows/win32/api/roapi/nf-roapi-rogetactivationfactory)，用同一接口注销通知并释放后再退出该线程的运行时。最后一个播放器退出后，下一实例不能复用前一实例的接口。
- 只有订阅分析时才保留短时双声道环形缓冲。宿主按需读取 `Player::spectrum`，其计算在调用方执行。仅分析副本匹配设备混音采样率，FFT 窗口排除输出队列中未播放的样本。频谱字节、单声道和左右声道的 PCM 均方根沿用 Web Audio 的 Blackman 窗、平滑系数、分贝刻度和静音门限。

- Windows 宿主在收到新样本通知后按需计算频谱。支持共享缓冲的 WebView2 只读两个交替使用的显示槽，帧包含命令序号、采样率、时间、三路 RMS 和频谱。写完才发布序号，读端复制后复核序号，按当前命令代次使用。无法建立映射时按动画帧请求等价二进制数据，最多一个请求在途。取消显示订阅时两端都释放资源。普通 IPC、共享缓冲和 WASAPI 代码分别由宿主和设备模块负责。

## 音频分析与 Canvas 生命周期

- 音乐节拍预分析在音源第一次收到播放请求时并行进行，不阻塞播放。`music_decode_beat_window` 以数据库曲目 ID 定位已登记文件，按打开的文件身份与变更信息核验缓存版本。命中只返回 24 字节头，版本不可用时跳过缓存。未命中最多解码前 30 秒、22050 Hz 单声道，返回同格式头和二进制 PCM。`music_cancel_beat_window` 取消旧请求。节拍计算在 `src/workers/beatAnalysis.worker.ts` 执行，前端只缓存最多 32 个带版本的结果。失败回退到实时分析，不影响播放。播客不得进入此链路。
- 可视化采样由普通窗口中的音乐播放共享，quickplay、收藏及其他普通页面与正在播放页沿用同一总线；浏览页面切换不重启采样或触发节拍预分析。仅在音乐正在播放、音量非零、窗口文档可见且未开启减少动态效果时采样；小屏与播客播放停用。光焰在暂停、静音或减少动态效果后收敛并停止连续 rAF；拼贴在暂停或减少动态效果后收敛停转，静音时仍保留封面运动。Canvas 由封面加载、尺寸、播放状态或可见性变化唤醒。
- 当前 DSP 参数以 `src/hooks/useAudioEngine.ts`、`src/utils/visualizer.ts`、`src/utils/zuneSpectrumGlow.ts` 为准。既有4096点FFT（平滑0.35、上限−12dB）继续供节拍与12频段分析；底部光效使用独立左右声道的2048点FFT（1024字节、平滑0.35、−100…−12dB），每4个相邻字节求平均再除255，形成256频段。只读分支在播放输出之前接入，使用speakers显式双声道上混后分离，单声道在两侧显示相同真实信号，立体声各自独立，反相声道不会因合并抵消而让光效消失；分支不连接destination，不改变听到的声音。创建失败时使用已有真实单声道频谱回退，不阻断播放。逐声道PCM静音门限压制FFT残留；播客、小屏、暂停、静音、隐藏及reduced-motion不采样。总线新增`glowBands`40项空间频段与`sourceKey`，仍保留既有节拍／轮廓字段；光效不消费预测拍点。
- 色彩连续性约束：初始化和换封面时不得产生空间断层。当前用连续 RGB 插值，旧嵌套 HSL 最短弧插值在色相接近 180° 时会跳变；若更换算法，需要覆盖该回归场景。

可视化必须使用真实音频分析，播放音乐时不允许用空闲动画冒充。

WebView2 隐藏原生窗口时可能仍报告 `document.visibilityState = visible`。`useNativeWindowVisibility` 在原生尺寸、焦点、文档可见性变化以及主动最小化、隐藏时读取主窗口可见状态。连续尺寸变化合并查询，请求中发生变化须再校准。仅在原生事件不可用时低频兜底，查询失败会重试。状态变化通过 DOM 信号停用或恢复音频采样与 Canvas，不增加窗口权限。

主窗口隐藏或最小化持续 15 秒后，复用同一查询做一次校准。Windows 宿主按实际窗口可见性决定是否请求 WebView2 的低内存目标，恢复显示时显式切回正常目标。计时由 `useNativeWindowVisibility` 管理，短时切换或组件卸载会取消。该提示只影响运行时的内存策略，不挂起页面、暂停播放或裁剪进程工作集。旧版运行时不支持时保留正常行为。

关键约束：

- Tauri `convertFileSrc(path)` 默认走 `asset` 协议（通常是 `http://asset.localhost/...`）。
- `asset` 初始无文件访问范围，原生命令通过 `image_scope.rs` 仅授权返回的封面与艺术家图片；校验扩展名、图片文件头和 8 MiB 上限，不授权目录或数据库文件。CSP 的媒体与连接入口只允许本地应用和受控协议，图片加载仍需原生文件范围校验。
- dev 下页面源通常是 `http://localhost:5173`（vite 端口 5173，strictPort，host 127.0.0.1）。
- Web Audio 可以播放跨源媒体，但媒体响应缺少有效 CORS 头时 `createMediaElementSource` 输出全零。
- 兼容路径使用自定义 Tauri 协议 `zone-audio` 播放音频：
  - `convertFileSrc(activeTrack.path, "zone-audio")`
  - 响应带 `Access-Control-Allow-Origin: *`、字节范围支持、正确的音频 content type
- 主 `<audio>` 保持 `crossOrigin="anonymous"`（`App.tsx` 中既有属性赋值也有 JSX 属性）。
- `zone-audio` 路径需要百分号解码与路径/音频格式校验，Range 响应保持分块上限，不能放宽为任意文件读取或无界响应。当前实现按本地路径读取受支持音频，并非数据库 ID 白名单；不要将其误描述为只允许已入库曲目。
- 除非有充分理由，不要再引入第二个隐藏的分析用 `<audio>`。兼容路径的音频图如下。

```text
audioRef -> MediaElementAudioSourceNode -> AnalyserNode -> GainNode -> destination
```

播客开启语音均衡或静音加速时，`podcastAudioEnhancement.ts` 在 Analyser 与 Gain 之间按需插入 `podcastAudio.worklet.js` 的 AudioWorklet；模块以独立本地文件加载，保持既有 CSP。音乐及关闭增强时逐样本旁路。均衡基于真实 PCM RMS、用户音量补偿和有界平滑增益，静音不提升底噪；持续静音 350 ms 后临时加速至所选倍速的两倍（最高 3 倍），声音恢复时回到所选倍速。暂停、定位、音源或偏好变化均清空检测状态并使旧消息失效。处理不依赖可视化 rAF 或 React 逐帧状态，在减少动态效果和后台收听时仍工作；Worklet 失败则重新连接原声链路并提示，不中断播放。

- 未下载播客经 `zone-podcast`、已下载播客经 `zone-audio`，二者都复用主 `<audio>`；播客不得进入音乐 queue、收藏或播放统计，也不得触发音乐的整文件节拍预分析。

如果可视化看起来是假的或从不响应，先在 dev 控制台检查：

```text
MediaElementAudioSource outputs zeroes due to CORS access restrictions
```

## 正在播放的视觉方向

普通页面的底部也复用 `AudioGlowCanvas`：由 App 挂在 `.shell` 下，位于页面内容与透明播放条之后，切换 quickplay／收藏时不跟随页面滑动或重新挂载。播放条不设独立底色、边线或阴影；quickplay 底色在下沿淡出，收藏保持纯白阅读面，保留控件的布局空间和焦点区域。普通页面光焰亮度由 `base.css` 的 `.shell > .audio-glow-canvas` 控制，浅色浏览界面的底栏使用低透明度乘算混合，信号和停转条件不变；共用画布尺寸仍在 `now-playing.css`，正在播放页继续在自身拼贴之上绘制光焰。播客播放不展示音乐光焰。

正在播放页应贴近 Zune 4.8：

- 背景：
  - 视觉层为 Canvas 实现（`NowPlayingMosaicCanvas` + `AudioGlowCanvas`，测试 `tests/nowPlayingCss.test.mjs` 断言其为 canvas 而非旧 SVG 分层）。
  - 用本地专辑/艺术家图片做拼贴。`buildNowPlayingWall` 复用收藏索引中的专辑原始顺序、最先有图的专辑及按署名归组的艺人图片，建立固定 20 项素材池：当前专辑、队列前 20 首的去重专辑优先，再从有图曲库补齐；已补充的当前艺术家照片（`artist_image_path`/`artist_images`，去重后上限 4 张）加入候选并占用对应的专辑名额。素材不足时整个候选池均匀循环填满，按素材身份稳定打乱；同专辑切歌使用曲库规范封面，不重排素材池。大封面与共享封面仍只用专辑封面。
  - 拼贴几何独立于素材池：`MOSAIC_BLOCK_CELLS` 使用 Zune 4.8 的 49 格重复定义，基本格 70 逻辑像素，封面四边各留 1 像素（小格封面 68×68），块步长 12×10 格，大格为 3×3／4×4；边缘格填入相邻块留白。超大逻辑窗口超过 8×8 块容量时放大基本格，避免露出空白或无界增格。只生成视口及入场／转面余量内的格子，块坐标和格序构成稳定身份；真实缩放按身份接续已解码图片及正在转动的正反面，不按新数组下标重映射。
  - `mosaicPalette.ts` 保存原版五组心情色板、每组五套 RGB。初始化随机选组，组内每 20 秒选色、4 秒线性 RGBA 过渡，照片片段保留从零向目标的入场。专辑墙首次绘制前准备目标色板，避免先露出裸灰封面、再被零色光场压黑、最后重新上色；这是对原版可见入场的体验适配，不能据此宣称原版 Effect 内部没有首轮零 RGBA 动画。暂停入场或减少动态效果直接使用静态目标；本地资料不推断历史在线心情标签，不给颜色附加取色增益。`mosaicLighting.ts` 沿原版归一化路径移动两束点光，按 Iris 的距离平方衰减及 Overlay 组合求色。`irisGpuRenderer.ts` 先将封面材质写入 RGBA8 墙面，再逐片元计算浮点光场并 Overlay 到 Destination，保留中间墙面的 8 位写回，避免提前量化灰度及低分辨率光场。距离和光源位置使用物理 WorldView 像素，衰减为 `500/(700+0.005×distance²)`；500 是分子增益，不是硬截断半径。使用未封顶 DPI，独立于最多 2 倍的光栅倍率；尺寸或 DPI 改变立即更新，包括暂停后的静态画面。稳定墙使用完整强度 Overlay；灯 Graphic 入场独立使用原版两秒 EaseIn(10,0.5)，不借用网格最迟完成时长或线性全墙遮罩；首轮入场时钟只建立一次，StrictMode 和元数据更新不能跳过或重播；不叠加全画面暗角、斜向／底部压暗或 CSS grade，歌词模式保留自己的遮罩。路径初始化随机选取三组之一，使用原生 SCurve(2.5)。关键帧为 float32(i/N×90) 秒并四舍五入到毫秒，重复终点也计入 N；两灯各自循环：75/72、77.143/77.143、72/77.143 秒，不能共同归一为 90 秒。专辑墙直接显示 WebGL 完整帧，不再经过同尺寸的 2D 画布逐帧复制。WebGL2 不可用时尝试 WebGL1，初始化、上传、帧输出或 context loss 失败时才创建 2D 画布，同帧完整回退原有色场与网格。只在完整绘制后替换表面，不推进两次素材状态，也不每帧重试失败 renderer。暂停时丢失上下文也触发重绘，收稳后继续停转。
  - `mosaicGpuWall.ts` 复用渲染器已有的未照明 RGBA8 纹理。静止格不重画，光场每帧照常合成。单格变化时对前后投影取并集、向外取整并保留一像素边界，按原顺序重画相交格。入场、多个格同时变化、视口或 DPI 改变、非固定相机均完整重绘。只在输出成功后保留上一帧输入，不能拿部分绘制结果继续增量更新。
  - 专辑墙整体位置和比例固定，去掉时钟驱动的平移／缩放；运动只来自单格入场、翻面和素材交接。环境封面转动独立于音频频谱，不等候节拍；各尺寸已就绪格子都可参加，一次只转一格，完成新图淡入尾段后再等待下一间隔。`mosaicProjection.ts` 使用 Iris 默认窗口的共享视口相机（Eye.z=-10、Zn=5、单位为视口最长边的一半），焦距为物理视口最长边的 5 倍。原版 Frame 的 DPI 根布局只缩放 XY，Z 保持逻辑单位，因此 CSS 坐标中的相机距离为 `5×max(width,height)×max(1,devicePixelRatio)`；绕 Y 轴转动时右边向负 z 靠近相机，投影 helper 仍支持父级 xyz 缩放和平移，生产墙面使用单位变换。Canvas 补偿 D3D9 的半像素偏移（逻辑单位 `0.5/DPI`），平面保持原位。相机使用未封顶 DPI，主画布光栅倍率仍最多 2；通过 resize／resolution media query 更新，无需持续轮询。仅 DPI 变化保留磁贴、已捕获正反面和翻面时钟。GPU 使用两个三角形并保留 clip W，让纹理 UV 透视插值；原始图片按中心裁切 UV 直接线性采样，独立纹理 CLAMP_TO_EDGE 对应原版已采图集的复制边缘 1 texel gutter，不人为内缩半 texel。Canvas 回退仍用最多 16 个仿射三角形与最长边不超过 1024 的复用离屏表面，并统一合成透明度；其预制灰度、方形裁切和网格近似只用于降级。正反面仍在侧面交接。旋转先结束，透明度随后收稳。翻面使用原生五次 Bezier 标量柄值 (1,1)，背面保留原版 1ms 的姿态保持。入场透明度与缩放分别使用原生 EaseIn(5,0.5)／EaseIn(10,0.5)，不能从同一个 alpha 推算 scale。时长和曲线参数分别由 `NOW_PLAYING_MOTION`／`NOW_PLAYING_CURVES` 维护，求值在 `src/motion/irisCurves.ts`。
  - `NowPlayingArtistCanvas` 是艺术家照片背景层。空场景与预加载只维护布局和时钟，实际需要合成时才分配表面。退场保留最后的可见像素，淡出完成后释放表面。仅使用已获准加载的真实本地补充资料，不另发网络请求；同一艺术家规范资料池至少 2 张图片解码成功才切入。先显示拼贴，再以慢速照片平移／缩放片段轮换；同艺术家切歌接续场景，换艺术家或有效图片不足时从当前合成画面退回拼贴。照片池最多 4 张，解码边长与超时有界；完全覆盖时停止背后的拼贴连续绘制，退出时恢复。场景与交接时长使用 `NOW_PLAYING_MOTION` 的 artist token，具体加载、暂停、隐藏与 reduced-motion 行为由组件和 `nowPlayingArtist.ts` 维护。 GPU 按原版 `BackgroundLighting` 静态绑定处理 raw 照片：去饱和 0.9、对比度 0.95，再与 Primary 相乘及两束灯／Fill 做 Overlay；Multiply 使用 Primary alpha，不套封面 0.35 或墙的外层 Destination Overlay。此照片树已由原版 `SlidingBackgroundClip` 的受控运行时 PS／常量／实际索引顶点核实；该宿主不代表历史在线照片入口恢复。GPU 材质后再做 Zone 可中断的照片交接；移除 GPU 路径的 CSS 重复滤镜，仅 Canvas 降级保留旧滤镜。照片宿主使用同类原版色板计时器；每个照片片段独立初始化随机光路、零 RGBA 入场和光场时钟，交接期间保留两套光路。换同艺术家专辑封面不重选颜色。光场和色板时钟仅在可见、播放且非 reduced-motion 时推进；暂停冻结，减少动态效果将颜色收稳。
  - 艺术家照片同时承载装饰文字：`artistTypography.ts` 从本地曲名／专辑名／艺术家名生成四种片段（逐字、多行、文字簇、斜排），每张照片随机选择一种并避开前一类型；文字簇与斜排分两个顺序阶段。原版字号、错峰与部分曲线来自 `NowPlayingClips`，具体行列位置、字体度量、末段淡出与中文换行是 Zone 适配，不能视为原版完整场景的逐像素重放。正常名称列表按曲名／专辑／艺术家去重；独立字段片段保留字段语义。不生成在线简介、缺省服务播放数字或歌词。`artistTypographyAtlas.ts` 按字素截取长名字、平衡连续中文换行，缓存不可变白色字形图集（每张最多 1024×1024；组件最多六张），逐帧只更新字形位置／透明度。GPU 在照片材质之后、照片交接之前使用白色遮罩与背景的 Overlay、Source2 alpha；文字纹理独立缓存最多四张，渲染期间不读取像素或上传变动图集。GPU 失效时 Canvas 分别合成两张照片与文字后交接，材质仍属近似降级。照片各自保留文字时钟；同艺术家换曲仅用有界文字交接替换名称，不重启照片／光路，快速切歌收敛到最新元数据。暂停完成文字交接后停帧，隐藏冻结全部时钟，减少动态效果保留静态前景并立即落稳；这些反馈时长与静态相位分别由 `NOW_PLAYING_MOTION`、`NOW_PLAYING_CURVES.artistText` 管理。文字仅在原有照片入口成立时出现，墙面不加艺术字；正常曲目卡和控制仍承担完整可读信息。
  - 换曲保留磁贴几何与已解码图像；新图解码完成后逐片交叉淡化，连续切歌接续当前过渡。同专辑不重建墙；缺失或失败封面保留旧图，首次加载使用其他已就绪封面补位。缓存淘汰不得清空仍被磁贴引用的画布。
  - 拼贴封面材质以 `mosaicCoverMaterial.ts` 为事实源：灰度权重 `(0.15,0.55,0.30)`、对比度 `0.85`，不额外压暗 brightness。原版转面 COLOR0 捕获确认先将 Graphic `0.35` 与动画、父级透明度相乘，再截断到 D3DCOLOR 字节；稳定值为 `89/255`，动态值由 `mosaicCoverVertexAlpha` 求出。GPU 先 LINEAR 取样 raw 彩色纹理，再计算浮点材质及源 alpha，写 RGBA8 黑格底；旧、新素材分别求材质再混合预乘结果，避免透明源在交叉淡化时变亮。拼贴专用解码缓存和 GPU 源纹理缓存各容纳两组墙面素材（`nowPlayingWall.ts` 的 `WALL_MAX_IMAGE_CACHE`，当前各 40 张）。换组时先把仍使用的解码图移到最近使用端，再并发加载缺图，GPU 按访问顺序淘汰。独立照片渲染器保持 96 张上限。复用一个有界墙面目标，不逐帧上传、读取像素或预制方形转面图。Canvas 回退才预制黑底不透明灰度表面；转面外乘量化后的相对透明度。不超过解码边长上限的封面／照片保留原 `HTMLImageElement` 并以直通 RGBA 上传，避免 Canvas 预乘往返丢掉透明 RGB 和量化低 alpha；尺寸使用 naturalWidth／naturalHeight，不取显示尺寸。原版受控 PNG 的 CPU 解码及 PS1568 绑定图集保留源 RGBA，采样后才按材质 alpha 做 RGB 混合。超限图片仍经有界 Canvas 降采样，Canvas 降级保留现有近似。缓存淘汰不清空仍被转面／照片交接引用的原图。前景 `Cover` 保持原始彩色封面，不套此材质；失败回退不扩大资源访问范围。
  - 翻面固定正反两张已解码画布，在侧面切换，结束后保留反面；不与换曲淡入叠加。仍在淡入的磁贴和未就绪反面不参与翻转。翻转期间的新封面池等本次落稳后接入，重复尺寸通知不重建分配，真实缩放保留已有封面分配；暂停让当前翻转完成，减少动态效果直接收稳。
- 入场：
  - 页面以 `now-stage-dissolve`（纯透明度溶解）进入，无位移/缩放。
  - 队列面板先淡入，拼贴墙磁贴按离散随机延迟从 0.8 缩放到 1 并显现，普通曲目卡在拼贴末段到场；入场全部完成才启动闲置隐藏倒计时。共享封面飞行使用已解码的真实封面快照，文字在飞行期间出现，落位仅做短暂轮廓交接；返回时封面与页面同时退场，不等底部栏重挂载后起飞。时长与延迟由 `src/motion/tokens.ts` 的 `NOW_PLAYING_MOTION` 及 `src/styles/animations-responsive.css` 编排，不在本文固定毫秒值。
- 排版：
  - 允许大号、部分裁切的幽灵文字。
  - 功能性文字保持可读且克制。
  - 应用内避免解释性 UI 文案。
- 控制：
  - 极简线性控制；播放中无操作约 5 秒后 chrome 进入 `chrome-immersive`，返回、队列和底部控件在原位同步淡出，只留下拼贴与歌曲信息，无中间虚化态。鼠标或键盘唤回接续当前透明度，不重播页面入场，也不改变队列滚动位置；过渡参数见动效系统。
  - 暂停、页面入场、保存对话框、指针按住控件或键盘焦点仍在页面内时不进入闲置隐藏。文档隐藏／窗口失焦时取消计时，恢复后重新计时；隐藏的控制区使用 `inert`，不可被误点或聚焦，文档级键盘输入可唤回。
  - 控制区不应主导页面。
  - 歌曲信息中的艺术家与专辑可进入收藏详情；返回恢复正在播放页及入口焦点。浏览详情不改变当前曲目、队列或播放进度，统一由 `useNavigation.openCollectionEntity` 接入收藏历史。
  - 正在播放列表保持播放队列原顺序，当前曲目只高亮；超出可见范围时仅滚动列表使其露出。底部进度条相对整页居中，播放控件独立靠右，音量位于右侧控件下方；调整内部间距时保持这组 Zune 布局关系。此页隐藏全局设置入口，保留窗口控制。
  - App 通过收藏索引缓存队列曲目数组；正在播放页缓存队列行，播放进度更新不重新创建整条队列。缓存行通过 `useEvent` 调用最新播放动作，队列顺序、曲目资料或当前曲目变化仍即时更新。
  - 队列按钮切换整个列表的显示/隐藏，短队列同样可隐藏；退出经 `Presence`，隐藏期间不可聚焦，重新显示时定位当前曲目。歌词与队列互斥显示，关闭歌词恢复此前的队列显隐偏好。
  - 队列面板贴底部控制区上方，短队列按真实内容高度收合，保存按钮紧随列表；长队列达到可用高度上限后只在列表内部滚动。不得同时固定面板上下边界或让一首歌的列表撑满剩余空间。
  - 右侧控制组以播放键居中，两侧等宽；音量滑杆在下方居中常显，滚轮向上增大、向下减小，并限制在 0–100。循环关闭为灰色双箭头、列表循环为强调色双箭头、单曲循环为带数字 1 的强调色图标。
  - 音乐正在播放支持原生窗口全屏：按钮切换，Esc 优先退出全屏，离开页面恢复普通窗口。`useNowPlayingFullscreen` 串行处理切换与退出，失败保持可重试；仅新增 `core:window:allow-set-fullscreen` 权限，全屏期间隐藏标题栏。
- 可视化：
  - `AudioGlowCanvas`以橙、粉两层各40张软光贴片形成底部连续光晕。左侧编号按255→1递减、右侧按1→255递增；低索引位于中间。每片宽度为区域9/48，步长1/48，底部锚定、基础高度90逻辑像素。来自原版UIB的目标为橙`ScaleY=1.5×x³/Alpha=0.5×x³`、粉`1.5×x²/0.5×x²`。两层在各自循环边界取总线最新输入，以Iris Log权重20/10接续；周期67/50ms由`NOW_PLAYING_MOTION`维护，权重由`NOW_PLAYING_CURVES`维护，不宣称周期等于音频分析帧率。
  - 光片纹理为Zone自行绘制并缓存的200×25透明软光，Canvas用source-over、既有CSS层用screen；这些颜色／形状／合成选择是适配，原版最终光片blend和动态顶点量化尚未采集成功，不宣称逐像素等价。每帧最多80次drawImage，不逐帧生成像素光场或上传纹理。无信号收敛到零，不描边、不画固定中央山形，不加入时钟正弦或固定入场扫光。换音源清除旧光片；暂停、静音和reduced-motion归零后停止rAF；隐藏立即取消并清动画历史，恢复由最新真实信号重新接入。
  - 外层 `.visualizer` 背景保持透明或极淡。
  - 避免规则滚动的正弦波，运动由低频/低中频能量与波形包络驱动。
- 歌词模式：
  - 与「正在播放」同一空间的第二状态，不是新页面；背景拼贴与歌曲信息保持连续。
  - 当前行是空间中心，相邻行随距离降低透明度、缩小并轻微模糊；逐词进度由 `requestAnimationFrame` 直接读音频时钟驱动。
  - 同步、手动浏览与导出约定见 [歌词规范](lyrics.md)。

## 参数与动效的适用范围

保持真实音频响应、色彩连续、控制区可读以及暂停/隐藏后停转是行为约束。FFT、频段数、attack/release、画布高度与入场延迟是当前实现参数；在任务范围内可根据实测调整，并同步代码、相关测试和本文，不能用假波形替代真实信号。DSP 包络不是 UI 转场时长。

通用导航、Presence、FLIP、token 与 reduced-motion 接线遵循 [动效系统](../motion-system.md)；视觉排版遵循 [组件规范](../component-guidelines.md)。

### Zune 4.8 参照边界

本机 4.8.2345.0 的 `ZuneShellResources.dll` 中 `NowPlayingAlbumGridDefs`、`NowPlayingMusicBackground` 与 `Animations` 分别定义拼贴格局、素材池和换面调度、分层关键帧；`ZuneShell.dll` 的 `TransportControls.CreateAlbumListForBackground` 证实队列优先及 20 项填充逻辑。原版底部 `BottomToolbar.SpectrumAnalyzerAnimation` 单独消费真实左右声道频谱，环境配色与封面计时器不代表音频响应。

Zone 借鉴固定格局、素材池分离与转面／淡入时钟。`UIX.renderapi.dll` 中的 `Dx9PointLight2DElement.Generate`、`Dx9BlendElement.Generate` 补齐点光衰减与 Overlay shader 证据；`NowPlayingClips` 的编译资源证实照片片段的 32 秒线性平移／缩放。原生 `UIXrender.dll` 的 Animation 消息分发表、曲线对象虚表与求值函数确认五次 Bezier、归一化指数及 Ease 的分段拼接；窗口初始化、resize 矩阵更新及 BeginScene 上传确认默认全局透视。实际 DX9 shader 字节码与设备常量回读进一步确认未转置的行矩阵 WorldView×Projection，以及 DPI 根布局的 XY-only 缩放；不同 shader 的最终 WVP 可位于 c0–3 或 c4–7，不能把 preshader 输入参数表当作最终 GPU 寄存器映射。显式 Camera 的托管默认 Eye.z=-4／Zn=2 与窗口默认不同，不用它推断未绑定 Camera 的正在播放。稳定打乱、最多 4 个艺术家照片槽、每次转面及淡入完成后再等待下一间隔、暂停／隐藏停转、Canvas 半像素补偿与共享封面 FLIP 都是 Zone 的适配。历史在线照片／心情／简介／社交统计依赖不复刻，照片层使用本地资料；纹理网格与素材不同，不能宣称逐帧像素等价。探索截图、资源哈希和反编译输出保存在本地 `docs/`，不作为其他 checkout 的验证前提。

## 验证

- `src-tauri/` 下 `cargo test --locked --lib` 同时覆盖应用和独立库。安装含 libmp3lame 和 libvorbis 的 FFmpeg 后，在根目录运行 `node scripts/qa/playback.mjs`，用临时双声道音频验证七种编码、96／192 kHz 高采样率 ALAC、无损逐样本、变码率裸 AAC 尾段定位及带编辑列表的 AAC 跳转波形。在允许播放测试音的 Windows 客户端补 `--output`，通过默认设备低音量验证时钟、静音、暂停、恢复、换曲、同设备重建与自然结束。测试不改变系统音量和默认设备，真实热插拔与设备录回单独验证。

- `tests/mosaicPixelLighting.test.mjs` 使用已提交的原版 PS 指令、设备常量、混合状态与 CPU 顶点快照夹具，经独立解释器对照生产点光场及 Destination Overlay。夹具保留原始常量，测试仅替换明示的受控路径位置，色板直接对应捕获常量；不要求其他 checkout 具有本地探索文件。原版稳定墙的两束灯和 Primary alpha 为 1、COLOR0 为白色，设备 RGB 使用 SRCALPHA／INVSRCALPHA，独立 alpha 使用 ONE／ONE，纹理及写出 sRGB 转换关闭。GPU 墙面保留这些混合与中间 RGBA8 边界；Canvas Overlay 仅作不透明墙降级，不推广到照片 shader。
- `tests/mosaicAmbientLighting.test.mjs` 核对不同灯的原生毫秒循环边界、运行时色板锚点、20 秒选色及 4 秒线性 RGBA、照片光路独立初始化和暂停／减少动态效果；实际组件测试同步覆盖固定网格、一像素 padding 和换封面保持色板。
- 在支持 WebGL 1／2 的 Windows 上，按原生产物流程构建新的隔离身份后，使用 `node tests/run-native-artifact.mjs --mosaic`。用当前工作区的渲染模块在产物 WebView 中先以固定输入连续整帧重绘，单独记录光照前后的重复性。再改变光照时间，比较六组成对的完整重绘，底图和光照均须逐像素一致。随后在同一 WebGL 上下文用独立的变化记录，在相同输入和时钟下逐像素核对局部绘制与完整重绘的墙面纹理和最终光照结果。正式帧不重试，覆盖分数 DPI、2 倍光栅上限、正反方向翻面、交接、多封面与静态光场。每个正式帧还在参考底图和时钟不变时单独重复光照，不覆盖原始对照结果。结果写入测试报告的 `mosaic-frames.json`，各层记录不一致的首个像素坐标和 RGBA。正式帧任一对照存在像素差异或没有执行局部重绘就失败。该夹具不能替代应用页面的实机操作和视觉检查。
- `tests/mosaicDynamicAlpha.test.mjs` 用实际 INDEX16 引用、COLOR0 和 WVP 夹具，从旋转矩阵独立核对转面量化与旋转落地后的淡入尾段；`tests/mosaicAtlasSampling.test.mjs` 用真实图集 border 字节核对复制 gutter 与独立纹理 CLAMP。`tests/irisGpuRenderer.test.mjs` 核对 UV 裁切、clip W、光栅预算和不可用降级；实际 React 组件测试覆盖失败整帧回退、front/back 接续、照片材质接线和资源释放。GPU shader 编译、方向、混合／量化和性能仍须在真实 WebView2 验证，Node mock 不能替代。
- `tests/irisPhotoMaterial.test.mjs` 使用受控原版照片 PS1568 的 52 条指令／54 slots、常量与白色索引顶点，通过解释器核对去饱和 0.9、对比度 0.95、Primary alpha 替换图像 alpha，以及最终整 RGBA 乘顶点颜色；最终 alpha 不在加灯前截断。`tests/irisTransparentTexture.test.mjs` 保留独立 PNG 压缩数据、原版 CPU 解码和实际索引 draw 的图集小区域，核对 straight RGBA、复制 gutter、采样与前后原状态一致。两种夹具不推断历史服务或音乐库封面缓存的行为。直通输入与低 alpha 的实际 GPU 像素仍须在 WebView2 验证，包括 WebGL1／2。
- `tests/mosaicCoverMaterial.test.mjs` 对照封面 PS 的本地 DEF、5 条指令、原应用索引缓冲写入与实际被引用顶点的 COLOR0。设备常量回读可能保留其他 shader 的值，不能替代本地 DEF；共享 VB 中未被当前 draw 引用的顶点也不能证明其透明度。测试以受控图片 RGBA 验证黑底合成，不把生成的样本当作原版纹理像素。拼贴组件运行时测试还验证材质缓存、静止/转面一致及新图交接。
- `npm run build`、`npm test`；音频轮廓、静音、seek 与生命周期行为重点看 `tests/visualizer.test.mjs`、`tests/audioGlow.test.mjs`、`tests/beatAnalysis.test.mjs`、`tests/visualizerBus.test.mjs`、`tests/audioEngineLifecycle.test.mjs`、`tests/canvasLifecycle.test.mjs`、`tests/nowPlayingCanvas.test.mjs`；`tests/irisCurves.test.mjs` 检查原生数值锚点与连续性，`tests/mosaicLightingProjection.test.mjs` 对照独立 S×V×P、保存的原版运行时矩阵锚点、不同 DPI 与有界纹理工作，`tests/mosaicFlipRendering.test.mjs` 检查实际拼贴组件画出的正反面、落稳、换曲、加载、缩放与 DPI-only 交接。投影调整还需真实 WebView2 检查屏幕两侧及各磁贴尺寸的接缝和裁切，验证实际高 DPI、未封顶相机 DPI 与 2 倍光栅上限的分离。
- 协议或原生解码变化运行 `cargo check` 与相应 Rust 测试；协议/发布路径变化还需 `npx tauri build --no-bundle`。
- 播放协议和可视化行为必须在真实 Tauri 音乐播放中验证：进入/退出、换曲、seek、静音、暂停/恢复、文档隐藏及 reduced-motion。纯浏览器 Vite 不能证明自定义协议或 CORS 链路正常。
- 光焰改动比较不同音乐及同一首歌的安静/节奏段落，检查峰位、宽度和局部亮度确实随信号变化；检查 quickplay／收藏／正在播放往返时的背景衔接、播放连续性和底部控件焦点。色场改动检查首次入场与换封面过渡。至少检查默认窗口和最小窗口，涉及高分辨率 Canvas 性能时补相应尺寸验证。
- 艺术家照片层检查至少两张有效照片、单张／失败照片回退、同艺术家切歌、切换艺术家、慢解码与快速切换；检查照片轮换交接、暂停／隐藏／恢复／减少动态效果，以及覆盖后拼贴确实停转。`tests/nowPlayingArtist.test.mjs` 和组件运行时测试维护这些行为；实际 Canvas 图像、协议加载与帧间隔另在 Tauri 验证。
- 队列改动检查单首／少量／长队列高度、点击中间曲目、上一首/下一首、显隐及重新显示时的定位；控件改动检查循环三态、音量滚轮/键盘/边界、原生全屏进入与 Esc 退出。闲置隐藏需检查淡出中唤回、滚动位置保持、键盘焦点、暂停／拖动／对话框阻止隐藏和 reduced-motion。`tests/nowPlayingChrome.test.mjs` 覆盖真实页面的闲置生命周期与队列交互，`tests/transportControls.test.mjs` 覆盖控制组件和全屏 hook 的竞争/失败恢复。封面改动检查慢加载、加载失败、同专辑和连续切歌，过渡不得中途变亮或露出空白。
- 启动应用遵循根目录授权规则；若必要交互验证无法完成，说明尚未验证的部分，不用静态检查冒充实测通过。
- 共享封面需检查底部栏与 quickplay 大封面入场、返回、飞行中反向、底部栏重挂载、窗口尺寸变化和 reduced-motion 切换，文字不等待飞行停稳，返程不二次起飞，最后不得残留克隆或隐藏的真实封面。`tests/coverFlipBehavior.test.mjs` 用可控 WAAPI 完成时钟验证交接、取消和返程生命周期；实际插值、布局及 CSS 编排另做浏览器交互验证。
