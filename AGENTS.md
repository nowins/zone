# Zone 项目指南

Zune 4.8 风格的本地音乐播放器，Tauri 2 + React 18 + TypeScript strict + Vite。

## 修改前按影响选读

用户明确指令优先于仓库约定。按功能跨目录选齐专题，先查标题（`rg -n '^#{2,4} ' 文件`），读相关章节、共用边界及验证要求。架构地图按符号查，性能历史按需查。路径相对仓库根。行为、安全和明确禁令必须遵守，当前实现和参数可经验证调整。文档与源码不符时核实并同步，缺陷不取消约束。

| 涉及的任务 | 修改前读取 |
| --- | --- |
| 模块定位、App 接线、架构或跨模块重构 | [代码导航与架构](design/engineering/architecture.md) |
| 产品成熟化阶段、跨会话续作或资产/播放专项实施规划 | [产品成熟化路线图](design/engineering/product-roadmap.md) |
| 播放与托盘生命周期、页面交接、持续绘制、封面缓存、歌词索引或其他性能敏感改动 | [性能基线与回归验证](design/engineering/performance.md) |
| 音乐播放控制、Web Audio、节拍分析、拼贴与光焰 | [播放与正在播放视觉](design/engineering/playback-visuals.md) |
| 歌词加载、Provider、解析、缓存、同步或导出 | [歌词子系统](design/engineering/lyrics.md) |
| 播客页面、单集/队列/进度、RSS、代理或离线下载 | [播客子系统](design/engineering/podcasts.md) |
| 音乐数据库、旧状态迁移、曲库扫描、保存或诊断 | [持久化与诊断](design/engineering/persistence.md) |
| 组件、页面、磁贴、文案或视觉样式 | [组件与设计规范](design/component-guidelines.md) |
| 动效、页面导航、Presence、FLIP 或 reduced-motion | [动效系统](design/motion-system.md) |
| 安装器、MSIX、商店、图标或发布配置 | [安装与发布](packaging/README.md) |
| 风险选测、回归矩阵、CI 产物或故障验证 | [Zone QA 技能](.agents/skills/zone-qa/SKILL.md) 与 [产物测试](packaging/README.md#github-ci-与原生产物测试) |

## 全项目约束

- 本地音乐优先。收藏按艺术家、流派、专辑、歌曲、播放列表组织，quickplay 支持固定。播客以收听、发现、资料库、播放列表为主，搜索和手动 RSS 为辅。
- 保持 Zune 排版、真实封面、媒体派生色和克制动效。避免玻璃仪表盘、卡片堆砌和大段说明。功能文字不得破损、重叠或溢出，保持桌面键鼠行为。新增功能文案与文档用中文，代码注释用英文。关键文案见 `tests/localization.test.mjs`。
- 复用 `Cover`、`Button`、`MetroLoader` 和深色 `Dialog`，例外见组件规范。动效以 `src/motion/tokens.ts` 为准，导航走 `requestNavigation`，浮层退场用 `Presence`，共享封面走 FLIP，统一支持 reduced-motion。
- Windows 本地音乐优先独立原生核心，与 App 唯一主 `<audio>`（播客及兼容播放）互斥。音乐和播客共用 transport，播客队列、收藏、统计、倍速和进度独立，不触发音乐节拍预分析。
- 可视化只响应真实音频，静音或无信号不伪造。暂停、隐藏和减少动态时按专题收敛停转。逐帧走 ref、DOM、Canvas 或 `visualizerBus`，不用 React state。
- 性能先判断是否需要工作、谁持有和释放资源。按需计算、复用、局部更新，无消费者时停止相关工作。核心独立于窗口和宿主框架，不牺牲功能、音质、视觉和稳定性。
- 音乐、播客、补充资料在 `zone.sqlite` 分表隔离。旧库（含 `podcasts.sqlite`）和旧音乐 localStorage 仅供迁移。失败保留原数据，恢复成功前禁止自动写回，不得误清其他类别。
- 在线歌词与播客 RSS、音频、封面各走受控 Rust 入口。保留 URL/DNS/重定向校验、响应上限、下载路径守卫。协议、网络、导出、删除先读对应专题。
- Tauri 不扩权。CSP 仅本地资源和受控媒体协议，开发额外允许 Vite 热更新。`assetProtocol.scope` 初始为空，仅由 Rust 命令放行返回的真实图片文件。权限以 `src-tauri/capabilities/default.json` 为准。

## 执行与提交

- 先查源码与约定，实施或修复推进至验证。常规可逆选择自行处理，缺关键决策或授权才询问并说明原因。未经本任务授权不启动常驻服务（含 dev），已授权不重复询问，启动前查重。
- 每个功能或聚焦修复验证通过后自动本地提交，用户要求暂缓则除外。仅暂存相关文件或片段，不混入、撤销或覆盖无关改动，不推送、发布或部署。
- 提交主题 `<type>: <English imperative subject>`，单行无句号，类型限 `feat|fix|refactor|perf|test|docs|chore`，可用英文短句补充取舍与验证。不改写历史。
- 必要验证失败或未完成时保留改动，除非用户明确要求先提交，否则暂不提交。交付说明变更、验证结果、限制和提交号，未验证不得报通过。无相关改动或新证据不重复已通过检查。

## 验证入口

按影响叠加下表与专题要求。纯文档不构建应用。源码或 CSS 守卫不能替代真实行为与视觉验证，不为通过而削弱断言。

| 改动范围 | 必要验证 |
| --- | --- |
| 仅文档/项目指引 | `git diff --check`；核对链接、路径、命令与源码事实；检查规则迁移无遗漏或冲突 |
| 性能敏感改动 | 按性能专题选测，运行相关回归，新增或改变的工作量与释放行为须有自动化断言。声称性能收益须提供同条件前后实测并披露回退，历史读数不作跨设备硬阈值 |
| 前端代码、样式、构建配置 | `npm run build`；被测逻辑、UI/CSS 结构或接线变化同时 `npm test` |
| Rust 代码 | 在 `src-tauri/` 运行 `cargo check`；行为变化补充并运行相关 `cargo test --lib` 测试 |
| 协议、Tauri 配置、发布路径敏感改动 | `npx tauri build --no-bundle`，并完成相关前端/Rust 检查 |
| 界面、交互与动效 | 检查相关真实流程、键盘焦点、减少动态效果以及默认 1180×760 / 最小 920×620 窗口；具体场景见专题 |
| 音频可视化与自定义播放协议 | 真实 Tauri 播放验证；纯浏览器 Vite 无法完整验证协议/CORS 行为 |

编译后由 Node 直接运行的 TS 模块相对导入写 `.js`，React 侧 `.tsx` 沿用无后缀。新增编译测试模块同步 `tsconfig.test.json`。真实播客网络 smoke 默认忽略，须显式 `ZONE_PODCAST_LIVE=1`。

## 维护

- 结构、命令、约定或数据流变化时更新所属专题，根文件只维护全局规则和入口。参数注明事实源，避免复制行号、数量、源码或把修复经过固化为禁令。
- `docs/` 仅本地探索和视觉证据，必要规则与验证须入库。`.tmp/` 产物不作正式源码修改或提交。
- 跟踪 `src-tauri/Cargo.lock`，CI 与原生构建用 `--locked`，更新依赖同步许可清单并验证。首发优先 MSIX，图标源 `app-icon.png`，生成和发布命令见发布专题。
