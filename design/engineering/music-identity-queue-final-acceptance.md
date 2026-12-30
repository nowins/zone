# 曲目身份、队列与资源最终实机验收（2026-12-29）

## 结论与边界

已将正式分支上的生产代码更新到 `c653032`，随后以 `6dbe598` 合入独立测试修复。生产源码与实际通过测试的 `e2b8bbaa72d97474c5e560eaacb70f079e2c48f7` 完全一致（`src`、`src-tauri`、`scripts`、package 文件）；保留正式分支的独立研究文档与测试。未推送。真实 Windows Release EXE SHA256 `ebed3c4aac33a2f672b4a5c37553072212e1e866dc6222b34ee0aeb75ff76474`。

## 实际前后对比

- 文件重命名：旧实现丢失曲目身份、队列和 6000ms 暂停进度；新实现保留同一 TrackID、队列条目、历史及进度，真实替换为另一录音时创建新身份，不吞掉旧关系。资产生命周期 16/16；播放传输 5/5、身份确认 7/7。
- 重复曲目队列：旧版针对该缺陷的实机 1/6；新版本独立 occurrence ID，前后切歌、重复、随机顺序冷恢复符合实际队列。最终 32/32 实机通过。
- SmartDJ 5/5；收听统计 6/6（仅跳转进度不计听过，正常结束与冷重启幂等）。以上六组共 71/71，Rust 322、Node 948 通过，Rust/TS/SQLite 规则 8748/8748 同一决策。业务核心仍为 Tauri-free `zone_playback`，没有引入新的 Tauri 耦合层。
- 被动恢复：旧版仅恢复 5000ms 就改写两条历史/一条状态；新版独立 SQLite 8 表触发器实际零写入，值和时间戳不变。429 扫描用例，60s 连续播放位置 65.0315s、零欠载和恢复；窗口托盘隐藏/恢复、渲染负载暂停、兼容路径资源释放及播客交接实际通过。队列实际 12/14 DOM 项。
- 窗口恢复首次两次失败不是产品故障：独立 Win32 监测显示 .NET MainWindowHandle 选择了 13px 或零尺寸辅助窗，真正主窗仍最小化。保留失败证据；独立测试代码修复捕获拥有的真实 HWND，验证 PID/进程创建时间、restore 前后 OS 状态，保持原 6s DOM 判定不变。同一 EXE 完整 GREEN；仅测试文件有差异。

## 证据与剩余工作

WT01 本地证据目录 `D:/Projects/zone-media-qa-integration/.tmp/identity-native-evidence`，最终索引 `e2-resources-003/final-native-gate-summary.json`（7 组结果及 SHA256），辅助窗故障 `e2-resources-002-window-observer.jsonl`，修正后 `e2-resources-003`。使用现有隔离 CI profile 与真实 WebView2/Rust/SQLite，未接触用户曲库。明确不是实际声学输出、设备切换、睡眠、安装包签名或升级验收。真实音频输出下一阶段以隔离合成信号进行 per-process WASAPI 校准；备份产品入口与外接盘拔插等此前保留的未完成能力、深入 UX 及长期可靠性仍待后续阶段。
