# Zone Phase 1.3 稳定曲目身份：实证与实施建议（预研，非已实施设计）


> 本文为实证预研，不是已实施或已通过的生产设计。原始可重现实验脚本、JSON、合成夹具和 SQLite 产物保留在 WT01 的独立研究目录 D:/Projects/zone-identity-research-20261228；本仓库不带入大型临时二进制。

基线：2026-12-28 `612d300f4d947f82565962a1ca947ee322b0186f`（原始资产审计基线 `7d5e904`，备份核心已接纳）。只读正式源码及历史审计，未读取或修改用户数据库、未启动 Cargo/GUI。全部实验为独立目录中的人工合成音频与合成 SQLite。B 的可用性后续变更必须在真实集成时重新核对。

## 1. 建议（一条路线）

保留现有 Track ID，**Track ID 是用户收藏、历史、统计、歌单、歌词等的逻辑实例标识，不等于文件、路径、内容 hash 或录音数据库的 ID。** 新 ID 由 SQLite 随机值（例如 `t-` + 128位 `lower(hex(randomblob(16)))`，主键碰撞重试）在首次建条目时生成；不改旧数字 ID、历史自定义 ID，不引入新的 ID 库。副本及硬链接默认各自独立，完整音频内容相同不构成合并授权。只把不同证据用于回答各自的问题：位置归属、是否可读、最近观察版本及录音内容等。

推荐最小数据库演进而非重造媒体库：保留 `music_tracks.id` 与现有所有 FK；现有 `path` 作为最后确认的真实位置记录，不再全局唯一。另设 nullable unique 的 `location_key`（实际路径语义的当前归属键；旧位置被新录音占用时原行释放该键，历史路径仍真实保留），再持久保存物理文件对象证据、文件 revision、内容证据和核验状态。第一版一条 Track 最多一个当前位置；无需 Recording 实体/多位置合并引擎。路径归属与 B 的可用性是不同字段：不可读、禁用、未确认、旧位置被换歌占用不能简单折算为相同状态。禁用或根目录离线并不等于位置消失，保留旧归属、证据与资料。只有已成功枚举的授权来源可以作缺失判定；离线/失败/取消不能触发跨路径自动认领。

`location_key` 不等于 FileID 或无条件 lower(path)。规范化应使用实际文件系统路径语义、打开后的可确认位置，保留 NTFS per-directory 大小写语义及非 Windows 路径；重复遍历同一个实际路径去重，不把硬链接（两个真实名字、一个对象）当重复遍历。同 ID 不同名字不合并。未能可靠规范化的位置保持待核验，不猜测路径。来源授权是独立门；恢复文档中的路径不是授权。

## 2. 实证：什么证据能做什么

`identity_probe.py` / `probe-results.json`（21次实际打开观测，C/D均为 NTFS）。Windows `GetFileInformationByHandleEx(FileBasicInfo, FileIdInfo)` 实测；复现当前 `file_version.rs` 的长度、volume serial、16字节 FileId、创建/写入/ChangeTime 输入与前16字节 SHA256，另算 `library.rs` FNV 路径 ID。以下断言在脚本中真实执行通过：

| 操作 | 物理对象 | 路径 ID/版本 | 整文件 / 音频数据 | 领域处理 |
|---|---|---|---|---|
| 同卷改名、移入子目录、仅改大小写 | 相同 | 两者均变化 | 完全相同 | 唯一且旧路径确实消失、内容验证相同才移动旧 ID |
| 普通字节副本 | 不同 | 不同 | 全相同 | 新独立实例，不承接资料 |
| 硬链接 | 相同，已实测多链接 | 路径不同；链接变化触发版本变动 | 全相同 | 独立名字/候选，不自动合并 |
| 同路径同对象原地改 WAV 标题，固定长度和 mtime | 相同 | path ID 相同，版本变化 | 文件 hash 变、PCM 不变 | 保留原 ID，仅更新标签 |
| 同路径同对象原地修改录音中间小段，固定长度和 mtime | 相同 | path ID 相同，版本变化 | 文件与 PCM 均变，但头/中/尾三段抽样均完全相同 | 不能靠抽样认领，旧 ID 保留、新 ID独立 |
| 原子替换 WAV 标签文件 | 不同 | path ID 不变、版本变化 | 文件 hash 变、PCM相同 | 已确认同路径的精确内容连续性可保留 ID；物理变化本身不等于新录音 |
| 真实 D→C 跨卷移动 | 不同卷+对象 | 均变化 | 字节相同 | 仅列候选，用户明确来源根/重关联确认 |

最强边界：`spoof_probe.py` / `spoof-result.json` on owned synthetic WAV。主动修改音频后调用 Windows `SetFileInformationByHandle(FileBasicInfo)` 恢复所有现有版本值使用的时间元数据，API成功，文件对象、长度、创建、mtime、ChangeTime、原版本全部相同，`file_version` 仍为 `07264520a80f6a7303a9a52161dacc36`，整文件 SHA256 已改变。此为主动恢复时间戳的极端测试，不表示日常扫描一般都会漏判；说明如果观测键完全相同且没有额外可信变更信号，不读内容就无法区分。因此 revision/hash(path) 仅可用于缓存和候选筛选，不是录音真实性认证。任何声学近似、抽样、标题时长亦只能提供提示。

实际压缩格式独立参考：FFmpeg 8.1.1 生成6秒合成音，FLAC/MP3/AAC M4A/Vorbis OGG 无重编码改标签。4/4 整文件 SHA256 变化，全部音频 packet hash 与完整解码 PCM hash 仍相同。这不是 Zone 运行时 Symphonia 通过，更不覆盖 MP4 edit list、MP3 Xing、AAC ADTS、FLAC 重压缩、链式 OGG/多音轨等全部变种。

## 3. 唯一推荐的内容核验

利用已经存在的 `sha2=0.10`、Lofty 0.22、Symphonia 0.5，不新增 FFmpeg、指纹模型或常驻进程依赖。Lofty 标签解析与播放有效性仍按 B 的职责处理；`src-tauri/src/music/pcm.rs` 的 30 秒中段/downsample 特征是推荐用途，不可用于身份确认（会跳过错误和只读局部，反例已证明抽样漏判）。

对完整字节 hash 相同的文件，先确认内容相同且位置归属规则满足；该 hash 可跨容器格式作为原始字节证据，但其不同不能推导录音一定改变，因为标签和容器元数据变化。推荐主要录音证据为**完整编码音频流强哈希**，使用现有 Symphonia probe/demuxer（本地 0.5.5 `FormatReader::next_packet`, `Packet.buf()`, `track_id()`, `dur/trim`，`CodecParameters` 的采样率/声道、extra_data、delay/padding）。沿用实际播放默认音轨规则，单音轨/可靠容器优先；在版本化编码协议中加入必要 codec config、音轨语义、音频帧/时间/trim 等可影响播放的参数与规范化边界，排除标签、路径、容器非播放信息。WAV 直接完整 PCM/data+格式即可。流式计算，不收集全 PCM 到内存。任意不完整 EOF、读取中变化、不可解析、音轨不明、算法版本不兼容都不生成“强证据”。全码流 hash 相同兼容元数据修改；不同只说明编码或内容不同，重新编码/重压缩/未验证容器仍列候选；不能盲目认定新录音。可选仅在冲突的极少量条目上完整确定性 PCM 验证，不能拿声学相似做强等价。

按需核验与状态：

- 普通扫描：位置/版本读取及现有缓存机制，稳定观测只延续 incumbent ID 作为**缓存连续性**，不声称重新证实内容，不额外逐个读取音频。发现 watcher dirty、revision 变化、不可靠 FS、归属冲突/换路径时提升为待核验；缓存版本相同不能否定真实替换。未核验状态可刷新，失败后保留原资料。
- 新曲目与旧库：新 ID 建立后以低优先级异步生成证据，优先有收藏/自建歌单、历史、手工歌词校准/元数据及正在使用的条目；首次对条目产生重要关系或将被消费时提升。旧库没有历史内容基线：已有路径可作为 provisional incumbent，不能杜撰过去的内容；记录“历史未核验”，在用户已授权的当前路径建立新的观察基线。已有历史 size/mtime 不相符或路径不可确认时不得未经确认认领；缺少任一关键基线时明确提示需要确认，不用路径 hash 重造老 ID。对首次安装100k首不阻塞全部计算，也不能让用户误以为已全部核验。
- 任何旧 ID 的新路径或新物理对象认领、恢复重关联、明显/可疑版本变化、存在旧资料且准备重新认领，必须拿历史可信音频证据与当前完整内容做对照；既有证据空缺或相似但非精确匹配只列候选。明确用户手动选择“找回原曲”才可覆盖不确定性，保留原 ID 与审计结果；禁止无提示自动迁移关系。
- 实际播放/取样使用当前有效位置，不使用历史 path；有旧资料且要求抵抗同 revision 极端替换时应对将消费的单首、而非全部曲库，做完整内容复验。普通可信版本可按成本将预取下一首、已核验且未发生写入的持有句柄作为会话内复用；不能输出不存在的保证。严格模式如每个真正新播放会话以完整内容复验，则单首大文件/NAS 会增加加载时间；应异步可取消或明确“验证源文件”，不能用自动乐观合并掩盖超时。实际被验证/解码的是同一打开句柄或受控只读快照，避免 check-by-path 之后再次打开已替换文件。Windows 可研究短期不共享写/改名；其他FS能力不可靠时重新检查、失败停播/保持用户记录。并发写入要丢弃本轮内容证据。

## 4. 匹配与扫描事务（规则矩阵，避免贪心）

先完整枚举授权来源、以真实路径语义去重，取得每个新位置的 open-handle 观察；先判断所有仍存在的旧归属，再建立同卷候选图，而不是按遍历顺序一看到相同 hash 就认领。保持旧路径已存在的实例优先，新副本独立。只有旧路径确实消失、旧物理身份可靠（同卷 + ID + 创建信息）、新候选和旧实例双向唯一、完整内容无矛盾且已有强证据确认，采用自动移动旧 ID；不满足一条均留待确认。不同卷/不同机器不自动认领。未验证旧资料不继承至新文件。可靠同路径原地/原子标签修改、完整音频等价并无归属冲突时保留旧 ID；明确新录音时旧 ID 释放 location_key、保留最后实际路径及所有资料，分配新 ID 当前占有该路径。只有强证据不同但可能重编码的情况不能仅凭 hash 变化决定，仅在足够内容佐证确定是新录音时建立新 ID，其他疑似替换将旧项标为未确认、暂不让新媒体承接旧资料；用户可确认作为新曲或找回旧曲。

一次 IMMEDIATE 事务更新旧位置、当前归属、缓存失效、修订号；扫描取消、证据失败、唯一键冲突或持久化失败不发布半成品；扫描结果与重载数据库走同一有效快照。不要重写原始音频标签/媒体。离线/损坏/半写入按 B availability 契约判定，不可将 unavailable 当明确删除/一定换歌；存在旧 path 但当前录音未确认者不对旧 ID 播放或结算。显式删除由用户触发，未确认、不可读、禁用并不删除统计、歌单、磁贴、歌词或队列引用。

## 5. 真实代码受影响面与迁移门禁

读取基线后发现：`library.rs:344/543` path FNV 作 ID，`:412` 内嵌封面缓存同 path-derived ID；`music/store.rs:147/156` 按 id upsert，实际 `ON CONFLICT(path)` 在`:123`是 music_folders，**不是** music_tracks。`db/schema.rs:62` music_tracks.path `UNIQUE` 是同路径双历史记录无法共存的真实约束。`store.rs:850-980` 当前缓存按 path hash、缺失按本次 ID 列表；`:453` list_tracks、`:621/1315` stats 查询、`:705` 注册封面、`:109/358/361` FK存在和关系写入等须明确当前/历史语义。`file_version.rs` 的版本哈希保留作缓存，增加独立物理身份观测（不把路径 hash 重命名为 Track ID）。`music/commands.rs` ScanReply 按修订号发布，B正在处理可用性，不应破坏其退回或已提交版本体系。

**不只修扫描：** `playback.rs:193` 按 `WHERE id=? AND missing=0` 返回 path，`:244` load，以及 `playback/store.rs:116` 自动下一首、`playback/src/decode.rs:35` 当前重新 `File::open(path)`。改动后切换为实际当前归属+可用性且经过所需的内容验证，避免旧 path 指向新录音。在路径可复用前必须测试这些读路径，包括 `beat_window.rs:32`、`music/worker.rs:181`、features 查询与异步分析结果（需确认 location revision 同一，过期任务不写回）、`tray/media.rs:16` 及封面授权。重要的独立风险：`src/hooks/usePlaybackControls.ts:556` 与 `src/utils/pcmFeatures.ts:30` 当前兼容 Web Audio 使用 raw path `zone-audio`；`audio_protocol.rs` 仅检查 path/扩展名/存在再打开，`lib.rs:229` 协议没有音乐库当前身份解析。单修 Rust native 会漏掉兼容音路；必须让实际音乐播放/特征媒体请求经已注册且有效的 Track ID/当前source绑定、请求代次，并按受控来源判断权限，而不是将备份路径作为授权。已有播客本地缓存路径入口要单独保留并验证；不可全局封掉它。`audio_transcode.rs` 同样核对缓存与当前源版本。现有 `nativeMusicAvailable` 回退行为不能绕过“源变化/未确认”失败。

歌词不要误伤：`lyrics.rs:110` 嵌入歌词 source ID 由路径 hash 派生；`:185` sidecar/manual ID 中也含路径；`useLyrics.ts:765` 以 `trackId\0sourceId` 保存校准。因此只保留 Track ID 仓库还可能丢歌词校准。材料移动时应按可信的**歌词源自身**（内嵌文本/sidecar 完整文本、格式与时间签名一致）建立旧 source ID 到新 source ID 的兼容关联/优先读取；手工路径丢失应留原绑定等待显式重关联，不把旧校准套到任意同名新歌词。自动封面路径缓存可再生，改为内容/revision 键，不应与永久ID混为一谈；专辑/艺术家磁贴按名称分组须单独确认标签变化如何处理。先保持这些用户关系原样（包含 orphan metadata link；现有 schema 对 `metadata_entity_links.track_id` 无 FK），不做合并或 ID 批量替换。

### 数据库可行性，不等于已批准生产迁移

`schema_probe.py` / `schema-probe-result.json`：独立 Python SQLite 3.40.1，提取当前真实 schema.rs CREATE TABLE DDL 子集，100,000 条合成曲目、18 个受保护相关表含播客。原 path UNIQUE 实测拒绝新 ID 同路径；示范 nullable unique location_key + 仅重建 music_tracks。迁移 1.475s，DB 25,886,720→45,023,232B；在 DROP/rename 后故障注入，旧 schema、100k行、受保护表精确回滚；成功路径 `foreign_key_check` 0、连接恢复 FK=ON，旧 ID 同历史 path 与新 ID 的当前归属共存、18 表未变。这不代表真实完整 Rust migration/SQLite版本、真实 Windows 特殊路径、证据字段或现有数据都已验收；示范只用已知 ASCII 合成路径填 location_key。

正式前备份与兼容：现有 V1 `backup.rs` 16表 `SELECT *`、精确字段顺序+版本/应用版本校验，schema新增字段必须禁止静默把新布局仍标 V1；B availability 也可能改变布局，应在合并后联合核对。迁移前以已验收的旧 schema V1 导出并真实恢复隔离库、固定旧版本 fixture 和读取器，数据库与前端手工资料在迁移前停止自动写入。目标仅在正式 schema 迁移时最小重建为必需；按 SQLite 官方 create-new/copy/drop/rename 过程（FK禁用必须在事务外，事务内完整 `foreign_key_check`，恢复FK；不先 rename 旧表、不写 `sqlite_schema`），保存所有旧 ID/FK、索引、触发器、列值及播客；迁移前保存可实际恢复快照，失败回滚旧 schema 和资料。V1作为旧 schema 内部恢复，不假装跨版本，后续再独立评审版本化逻辑字段格式、来源根映射和冲突预览。不能将 V1 旧材料自动授予路径访问，也不将新 schema 备份称为 V1。所有生产入口必须一并接入有效位置/可用性规则后才处理同路径复用。

## 6. 十万曲库成本

本机合成120秒单声道 44.1k WAV（10,584,078 bytes），暖缓存7次观测中位：打开+文件版本元数据 0.2048ms / 音频读0字节；全文件SHA256 10.95ms / 10.58MB；WAV PCM hash 12.39ms / 10.58MB。仅按样本线性推算 100k 首就是约1.058TB 累积读取，18.3min 暖缓存假设；真实机械盘/NAS/冷缓存和长文件可能远慢，非实测十万库扫描耗时。若假设均值6MB，则600GB、100MB/s 顺序理想也需约100分钟，真实随机I/O更慢。4种短压缩样本仅证明 packet hash 可避免完整解码；FFmpeg 进程启动占时，不能用于估算 Rust throughput。不能每轮扫描强哈希/解码所有文件，也不要加独立后台框架：复用现有扫描/feature job 思路，限制1个低优先级哈希工作、每项流式处理、可取消与节流，按用户资产优先；核验成本只扩展到发生变更/认领或被实际使用的相关条目。单纯数据库结构迁移与读音频应完全分离（100k行 metadata-only feasibility 实测1.475s）。正式的 10k/100k 性能验收统计新增实际读取字节、解析量、事务行数/峰值、首屏及播放预取延迟，不先拍一个绝对毫秒指标。

## 7. 推荐的第一批开发验收（本报告不实施）

1. 保留旧 ID 的窄迁移、v1旧schema恢复演练、同路径新旧实例共存及有效位置统一读路。模拟旧库升级真实 SQLite 和独立前端手工资料；使用旧非路径ID并关联收藏、2个歌单含顺序、队列重复、当前播放位置、播放会话/统计/历史、radio、磁贴及元数据、歌词校准和播客。迁移失败（DDL后/事务后半）逻辑/结构全回滚，重新运行幂等，重启/重扫一致；实际运行时原文件不改。100k 结构预算及不可用源保留。
2. 真实文件场景：同卷重命名/移动/大小写、同时出现硬链接和复制、多个候选，历史ID无误转；只有独一且精确证据确认移动。源断开不判删除，恢复后可回到原 ID；无法证明时明确待确认。原地主动恢复mtime、size、FileId（含全版本spoof极端例）仅依赖缓存不可宣称核验通过。完整证据检查必须捕捉其修改。
3. 生产 Symphonia/Lofty 实际验证 WAV/MP3/FLAC/M4A AAC/OGG Vorbis 支持；标签原地/原子替换、不重编码重写容器应确认保留 ID，录音变化/不完整/并发改写必须拒绝旧 ID 认领；重新编码、跨卷、无旧证据进入候选，不用相似度认领。其他支持格式（AAC ADTS、ALAC、复杂容器）、macOS/Linux、SMB/网络、热拔插、硬链接多候选、Windows case-sensitive 目录、恶意并发写入的完整端到端尚未验证，不能宣称全支持。负例独立于生产 matcher，不以 matcher 输出作为 expected。
4. Native/兼容两音路、自动下一首/Music/Podcast 隔离、worker 特征与 cover cache、歌词source映射的真实回归：旧ID不可再播放已占用历史path，新ID只读取它自己的当前媒体。新旧用户记录对比必须能证明旧曲资料未转移。扫描/播放在途变更取消与代次拒绝过期结果。真实发布版重开、二次扫描、备份恢复后重复执行。性能测量不触发生产用户大库阅读。

## 8. 参考（官方文档，用于规则边界而非借用产品实现）

- Microsoft [FILE_ID_INFO](https://learn.microsoft.com/windows/win32/api/winbase/ns-winbase-file_id_info)、[BY_HANDLE_FILE_INFORMATION](https://learn.microsoft.com/windows/win32/api/fileapi/ns-fileapi-by_handle_file_information)：文件对象+卷标识同一当前对象，但不保证长期不复用；NTFS同对象内容可被改写，不能将其作为录音 ID。
- Microsoft [FILE_BASIC_INFO](https://learn.microsoft.com/windows/win32/api/winbase/ns-winbase-file_basic_info)、[SetFileInformationByHandle](https://learn.microsoft.com/windows/win32/api/fileapi/nf-fileapi-setfileinformationbyhandle)、[Windows case sensitivity](https://learn.microsoft.com/windows/wsl/case-sensitivity)。
- SQLite [randomblob](https://sqlite.org/lang_corefunc.html)、[ALTER TABLE general procedure](https://sqlite.org/lang_altertable.html)；使用现有引擎特性，不发明迁移框架。
- MusicBrainz Picard [AcoustID](https://picard-docs.musicbrainz.org/en/latest/tutorials/acoustid.html)：声学指纹可在不同编码的相似录音间归组，是候选来源而非用户实例归属证明。beets [duplicates plugin](https://beets.readthedocs.io/en/latest/plugins/duplicates.html)：重复检测与明确去重/复制等动作分开，支持缓存计算的 checksum；可借鉴不默认合并、按需检查。
- 本地已使用的 Symphonia 0.5.5 官方源码 `symphonia-core/src/formats.rs`、`codecs.rs`；Lofty 0.22.4 已由 `library.rs` 调用。正式实现仍需在 Zone 真实 Rust 入口验证，不以独立 FFmpeg 样本替代。
## 2026-12-28 实际 Rust 编码证据补充（独立实验，不作为已启用功能）

候选 `170818e585e0dbf4b32ca74462b6709037ca2f7c`（本地 `zone-audio-evidence` 分支，未合主；证据工作区 `D:/Projects/zone-audio-evidence`）。现有 Symphonia 0.5.5 / SHA-256，实际 `cargo test --locked --release --lib music::audio_evidence::tests -- --nocapture` 6/6 通过（3m26s 编译、0.03s 测试）。`tests/fixtures/identity-evidence/README.md`、固定 SHA 与合成音频生成脚本在该提交，实际日志 `.tmp/audio-evidence/cargo-test-01.log`。WAV、FLAC、带可靠帧数与间隙参数的 MP3、完整单流 Vorbis OGG 的实测无重编码改标签场景确认成功；同文件对象、版本完全相同的录音覆盖能被完整内容变更检测。五类截断、多音轨、OGG CRC/链式及无可靠时序的 MP3 未误确认。

M4A 真实负例：AAC 完整编码包 hash 不变，但取消 edit list 后解码 PCM 变化。不能凭相同音频包宣称相同播放内容。现有公开参数门槛/时序证据不足，本实验明确返回不确认，不等于不支持播放。整个实验每次两遍全文件读取加解复用（OGG另行窄完整性检查），不能每次全曲库应用。正式候选只选择可说明、有限且必要的可信范围，并同时实现位置归属、用户关系、迁移与实际两路播放授权；不能将这段实验的格式能力或成本当作正式功能验收。