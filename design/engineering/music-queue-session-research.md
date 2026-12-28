# Zone 队列会话：重复位置身份和退出恢复（只读调查与实施建议）

> 原始实证数据、生产函数与组件调用脚本保存在 WT01 独立研究目录 D:/Projects/zone-queue-session-study；该研究并不是生产迁移验收。

检查点：已验收队列 bb81d33→3bfc231；C/媒体集成候选 0d9e5b2a022d66257e39540e5a1fbe6072d21d3b。没有修改正式项目、运行 Cargo、启动 GUI、改变用户资料或实现新架构。

## 1. 可重放的证据

| 行为 | 当前真实领域调用 / 历史原生观察 | 期望 |
|---|---|---|
| ABAC 从第一个 A 连按三次 Next | B→A→B；原 7d5e904 原生 audit 同样 B→A→B | B→第二个 A→C |
| AAB 相邻相同录音 | TS 连续 restart:A；Rust 队列源码也把目标 track 相同编码为 Restart | 第二个 A 是新位置，随后 B，最终边界 |
| 从第二个 A 在 0s Previous | TS 返回 boundary（indexOf(A)=0） | B |
| 从第二个 A Next | TS 返回 B | C |
| NowPlaying 渲染 ABAC，active Track ID=A | 真正的 production React 组件在 JSDOM 标出位置0、2均 aria-current；点击两行传出相同 Track 对象，无法区分位置 | 仅选中一个具体位置，两个点击发送不同 occurrence ID |
| 原生冷重开 shuffle=true | 原 7d audit：基础 ABIGHFCDE、active G/1.292s 不变，真实随机 BGICAFEDH→GEHIACDBF | 恢复实际退出前的随机次序（旧数据无排列字段时不能声称可恢复） |
| 已修行为保持 | 生产 planQueueInsertion ABAC 追加 D=ABACD；B 不可用时可播投影 AAC，持久 base仍ABAC。3bfc原生13/13，普通唯一记录随机次序保持、明确下一首以及关闭随机恢复基础序列已通过 | 不回退，不把身份迁移重新做成队列末尾修复 |

材料：
- inspect.mjs / evidence.json / inspect.log：直接调用 0d9e5b2 生产 TS 领域；从同提交 schema.rs 提取 queue、history、playback 原始DDL运行内存 SQLite（仅辅助 track catalog 简化为 ID FK）。ABAC、active A、位置1.25s 的同一持久快照匹配位置0与2，history是录音级去重，无法判定。ABCDEF、active C、shuffle=true 两个正常随机输入生成 CBDEFA / CABDEF，不能从现有持久字段恢复原排列。
- inspect-ui.cjs / ui-evidence.json / inspect-ui.log：生产 NowPlayingQueue 实际组件调用，非原生 GUI。
- 历史真实原生 D:/Projects/zone/.tmp/qa/music-audit-7d5e904/native.log 的 dup-*、before-restart/reopened/after-restart。
- 新版已验收队列13/13：D:/Projects/zone-queue-native-integration/.tmp/queue-native-evidence/new-default-003/result.json（不是本轮新增身份能力）。
- evidence.json.nativeCoreDelta：7d5e904→0d9e5b2，Native Queue/Program/advance 的 occurrence 查找不变，差异为 Listen 字段、结算和 Advance outcome 等；本轮未重跑 native 重复导航。

## 2. 当前边界与成熟做法

- zone_playback/src/session.rs 已是独立于平台的 Queue，保存 Track IDs 和可选 shuffled IDs；available/advance_with 按 indexOf/position 首次出现定位、目标 Track ID 相同时返回 Restart。
- transport.rs Program/Update、Controller.state.id、Checkpoint.id 都只传 Track ID。托盘 transport/connection.rs 的 upcoming/available 也是 Track ID 查询。但 tray live attach 已传现有 shuffled 次序，冷恢复才丢真实排列。
- usePlaybackControls.ts 已有 durable 队列、可用投影、shuffle order，已修 playQueueTrack 只移游标，但参数仍 Track。utils/playback.ts fallback 与插入均基于 Track ID。NowPlayingQueue、Compact、当前播放列表共用 CollectionTrackList，尚不能区别相同录音位置，后两处还有重复 track.id 作为行 key。
- SQLite music_queue_items(position PK,track_id,added_at)、music_playback_state.active_track_id/position_ms/shuffle flag 等，没有 entry ID、occurrence cursor 或实际 shuffle。musicPersistence.ts 差异与 positionOnly 也是 Track ID/TrackID array；Rust位置更新 WHERE active_track_id=?
- 成熟参考（官方）：[MPD protocol](https://mpd.readthedocs.io/en/stable/protocol.html)，queue item ID在加入时分配且移动位置保留，playid/moveid操作具体队列项目；[MPRIS TrackList](https://specifications.freedesktop.org/mpris/latest/Track_List_Interface.html)，同媒体多次出现在列表时必须有不同标识；[Android Media3 playlists](https://developer.android.com/media/media3/exoplayer/playlists)，基础队列与实际随机排列分开，修改尽量保持次序、关闭随机回到原位置。这些证明身份/顺序边界是成熟惯例，不规定 Zone 冷启或 repeat-all wrap 的策略；现有 Zone 的随机循环重洗行为保持。

## 3. 最小设计：给已有 Queue 增一个身份，而非建新状态机

三种 ID：
1. TrackId = C 稳定录音/资料库身份。来源移动与改标签按C证据维持；同路径替换为另一记录不能把旧 Queue entry 自动重绑新录音。用于源解析、元数据、封面、收藏和统计。
2. QueueEntryId = 一次排队 occurrence 的身份，加入/来源构建时生成，每个位置一份，移动、重排、随机切换、退出恢复保持。在当前队列域唯一，不需全项目 registry；沿用既有随机ID方式，DB迁移可 SQLite randomblob，UI可现有 crypto 随机ID方式，严格校验 UNIQUE。
3. Listen/session/source key = 实际播放/解码生命周期，一个 entry 也会重播。保持现有 Listen 和 native source key/revision，不能把 ephemeral source key 当 durable entry ID。

现有 Queue 内变为基础 entries [{entryId,trackId}]、可选实际排列（entry ID permutation）、当前 activeEntryId（可空），与现有 activeTrackId/position bookmark 共存。结合 Track 可用性投影给实际 transport 的 entries，不复制 Track 元数据。Rust Queue/Program/Update/Attachment、TS fallback 都传相同概念、但用已有实现承载。Step::Move 指定目标 entry 和其 Track；即使 Track ID 相同，不同 occurrence 也是下一次播放转换，不等于对同一个 entry repeat-one/restart。Rust可沿现有 load_next/新 source key，TS fallback 也必须推进具体 entry 和新 listen，不能仅看 activeTrackId 相同而跳过转换。

- UI 以 entryId 作队列专属 row key/focus anchor/aria-current/click payload。收藏、普通专辑内容仍TrackId；显式来源选择建立 entries，当前队列点击仅定位 occurrence。已验收的 track-level 去重/no-op 不擅自扩大成允许重复添加。普通媒体项的 next 仍按既有“移动一处已排队 occurrence”的策略，但先确定一个 entry，在 base/实际排列移动同一条，不能在两个排列分别找首次同Track；具体队列行直接操作应传 occurrence ID。
- 保存实际发生过的 entry permutation，不只存 seed；插入、删除、缺失恢复、循环已改变历史序列。保存完整 durable order/排列，再按可用 Track 过滤投影；不可用 occurrence 保留且可恢复原位置。Program目前只收可播 TrackID；需要传完整 entry 列表+明确可用集合（仍是小ID），否则 headless 只有可播子集，repeat-wrap 无法保留暂不可用行的相对位置。
- 继续用现有 Rust Controller 负责 native、托盘、SMTC。Native承载时它有实际游标和排列；UI Configure 更新基础、实际顺序和 repeat/availability 时保留现有游标，只有真正显式 source/entry 选择才切换，不因每次React刷新的Track ID重新查第一次出现。Update/attach 带具体 occurrence/实际排列，HTML fallback 沿已有 TS纯规则路径。同一日志/存储机制承担结构和cursor提交顺序，不额外创建 Session/data service。不在每次position变化复制全队列及排列。

## 4. SQLite / Backup：扩现有两张表

推荐（未实施，稳定身份原生验证后再做）：

- music_queue_items 保留 position INTEGER PRIMARY KEY、track_id FK、added_at；增加 entry_id TEXT NOT NULL UNIQUE 和 shuffle_position INTEGER NULL。一行一个 occurrence，后者表示实际第二种顺序；非负/唯一/完整集合验证，null表示未随机或历史未知。保持 position PK，以免破坏 V1/V2 的原始rowid排序。不要新建第三套 queue 表。
- music_playback_state 加 active_queue_entry_id TEXT NULL（可FK entry_id），与现有 active_track_id/position_ms 共存。写入校验 occurrence 引用的 Track ID 等于书签。
- 修改已有 replace_queue_and_history/upsert_playback_state/save_playback_state/Writer：结构、实际排列及cursor同事务。如果仍用现有DELETE+重插，先保留当前 entryId，最终队列仍有它则重新绑定（不能因暂时ON DELETE SET NULL丢掉）；真正删除当前 entry 则保留录音书签但清 occurrence，别猜另一相同录音位置。恢复时先插 queue 再 state，或 defer FK 并严格检查。新 positionOnly 必须同时比较 activeTrackId+activeEntryId，否则 A(e1) 的延迟位置可能覆盖 A(e3)；重复播放同一entry仍沿现有 writer/source key/revision保护。createMusicPersistence 差异比较 entries、实际排列、cursor，只有真实结构/顺序变化才写；native headless wrap写真正新排列，5s position checkpoint不写旧排列或全量队列。
- 旧SQLite：每一物理 position 分配一次独立 ID，ABAC保留四行及原 added_at/order。唯一匹配 active Track 时才可绑定 entry；多条或无匹配时 entry=NULL，保留 TrackID/position_ms。去重播放历史不是 occurrence history，不能猜“最近A即第二A”。真实选择队列行就解析；直接Next/Previous则沿已有无可播cursor的明确边界（首个/末个可播 entry）或一次性提示选择，不宣称还原正确历史位置。旧 shuffle=true却无排列时保留flag和基础，明确“旧次序未知”，后续新显式播放生成真实顺序；仅能pin唯一确定的当前 occurrence。
- C 现有备份已到 V2，兼容V1。backup_column 对非music_tracks默认所有列，insert_tables 强制精确列顺序，因此直接新增两表列会拒绝真实旧V1/V2，不能暗改V2。应明确V3：V1/V2冻结两表原列投影，旧包导入后在事务分配entry ID/迁移歧义；V3 保存 occurrence、shuffle position、active entry。现有 V2 Track身份字段和验证条件必须继续对V2施加（当前 if version==VERSION，升级时不能因此跳过V2验证）；V3 同样严格校验新字段、FK、唯一、排列完整性、逐表读回、hash。不让备份授予路径授权，C 的原始文件授权验证/恢复待扫描仍适用。
- 旧表迁移用原事务框架，新增必填ID列、旧投影 restore 时需能生成（CREATE 重建表使用安全 default randomblob 或明确在迁移SQL插入ID，验证SQLite约束）。V1/V2读回使用精确旧列投影，新派生 entry ID 不改变旧 payload/行顺序；V3读回也必须精确。不要以新的随机排列冒充历史缺失排列。

## 5. 兼容范围与实施门禁

- 播客独立域 podcast_queue(episode_id PRIMARY KEY,position,added_at)，有意禁止同集重复。共同UI保留episodeId进度/恢复，别把音乐entry迁移到播客或改播客统计。
- SmartDJ 推荐去重/喜好/ban/skip仍按录音Track ID；在已有 radio materialize/refill 中复用仍保留的 entry/current，只为新增推荐分配新 entry；普通来源退出旧radio、当前队列选择继续radio的现有契约保持。Radio queuedIds 不是另一份 queue 真相，冷恢复要与 durable entries 对齐、不能重建丢 cursor。
- 托盘/SMTC现有Controller available/upcoming 查 activeEntryId，而OS metadata/cover/音频源解析仍 TrackID；相同录音后一个 occurrence 也可有效 Next，封面缓存无需重新生成。Attach恢复 entry游标/实际排列不二次随机，不开额外Listen。C 同路径换录音旧entry不能自动指新Track；暂缺/禁用源只影响播放投影。
- 测试分级（稳定 Track ID 实机通过后，完整专项交付）：①实际Rust Queue与TS fallback相同向量 ABAC/AAB、previous、repeat-one/all随机wrap、缺失/禁用、明确next/append/no-op；②真实旧SQLite唯一/多义/无匹配书签、shuffle unknown、V1/V2实际包及V3roundtrip；③真实UI NowPlaying/Compact/当前列表的两个A仅一个当前项，分别点击A1/A2核验 native EntryID/TrackID/Listen；④现有隔离原生artifact的真实WAV冷关闭重启后完全恢复实际排列、cursor、bookmark；⑤托盘release/reconnect无停播无随机重洗无误结算；⑥既有asset15/queue13/identity/SmartDJ/Listen门禁无回退。旧真实RED、新GREEN；旧本身不存在的游标数据不作为“复原成功”。

本方案不实现新队列框架、额外数据库、跨引擎中间层或另一套状态机，只补齐现有平台无关 Queue、现有 transport/SQLite/backup 和 UI 身份边界缺失的实体与持久事实。
