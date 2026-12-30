# Phase 4.1 艺术家搜索排序验收

2026-12-30，实际缺陷：`searchLibrary` 已按精确匹配、字段前缀、单词前缀、包含匹配排序，但搜索艺术家区域使用收藏字母索引的 `filter/some` 重建结果，破坏已有相关性顺序。修复 `cb6566b` 只改 `SearchResultsView.tsx`，按既有搜索排名使用 `artistsByName` 解析同一对象；无新排序算法、数据格式、Tauri 耦合或新增能力。真实自动化入口由 `eeaab78` 补入。

## 同数据真实 Windows Release

两版均使用同一份合成 FLAC 元数据夹具（7 首，真实 FFprobe 核对过 title/artist/album），fixture manifest SHA256 `2f987cfbd9ab1c2d06f6dccec6954d129639a0f328a511728687f3764aa3ac32`。只扫描隔离 CI 曲库，不播放音频，禁用此 profile 的在线元数据和歌词查询。条件为真实 WebView2、搜索框输入全角“ＭＩＸ”、全部和艺术家筛选以及详情返回。

| 真实产物 | 结果 | 旧/新表现 |
| --- | --- | --- |
| 旧 `e2b8bbaa`，EXE SHA256 `ebed3c4aac33a2f672b4a5c37553072212e1e866dc6222b34ee0aeb75ff76474` | 12/15，退出 1 | 全部、艺术家筛选、详情返回后的相关性均失败；精确 Mix 排在风Mix 等之后 |
| 新 `eeaab780`，EXE SHA256 `969b6c7cbd7de41c3c729f9e5fae84199e357bf46dc8b8764a0f0e873396c173` | 15/15，退出 0 | 精确 Mix 第一，Mix 夜航、A Mix 现场、风Mix、Remix 后续顺序正确；返回后保持结果顺序 |

两版均通过实际标签、原始查询、完整匹配成员、打开对象和返回后的查询/filter/focus、曲目 ID、队列及播放意图不变、零收听历史新增、无实际播放、正式 Shell 隔离。只读 SQLite 复核相同的 7 文件 SHA/标签、零开放播放会话和收听历史。独立隔离路径的 ID 不相互强制相等，只检验各自前后稳定。小夹具在实际窗口不溢出，滚动恢复由 DOM 自动化验证，未宣称该短实机夹具已测试滚动。实际 grouped 截图明确可见新旧排名；返回截图包含入场动画，最终顺序由实际 DOM 断言确认。

## 自动回归和同条件规模观察

- 现行生产 React 组件/JSDOM 新测试覆盖中文/英文混合元数据、全角输入、精确/前缀/包含排名、详情返回的查询/filter/scroll/focus 及元数据更新后旧匹配消失；同测试旧 RED、新 GREEN。TypeScript 和相关 8 个测试文件 57/57 通过。
- 同一 Node React 生产组件 SSR、10,000 曲/5,000 位艺术家/3,000 匹配，预热后交替五次：艺术家筛选中位 459.12 → 383.57 ms（−16.46%），匹配身份集合完全一致；投影独立计数为旧 10,519,500 次艺术家属性读、新 3,000 次 Map 查询。全部结果中位 370.25 → 365.91 ms（−1.17%）。此为同机 CPU 搜索/渲染观察，不是完整 Windows 大曲库端到端延迟承诺。拼音检索仍属于后续能力，不借本修复宣称。
- 实施与复验均不改变生产资料和设置。实际文件、结果及脚本在独立工作区 `D:/Projects/zone-phase4-search-20261230/.tmp/search-evidence/`：`old-ranking.log`、`new-ranking.log`、`focused-regression.log`、`benchmark.mjs`、`benchmark-result.json`、`native-old-20261230-035006-285/`、`native-new-20261230-035107-628/`、`native-search-sql-readonly.json`。每次 native 目录含原始 `result.json`、`music-library-search.json`、4 张实机截图和 Shell 快照。复验入口见 [native artist search journey](../../tests/native/music-search-journey.md)。

本次验收仅结论为修复艺术家相关性排序并保持该真实使用旅程；未覆盖全面搜索新能力、在线元数据或任何音频 Phase 3 能力。
