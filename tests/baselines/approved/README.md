# 用户批准的原生视觉基准

2026-12-30 20:08:00（北京时间）用户查看了同尺寸新旧实机画面对照，明确选择「批准新基准，继续合并」。本次仅更新已审查的原始采集证据，继续使用零容差视觉门禁。

- 来源：[Windows CI 52741010256](https://github.com/nowins/zone/actions/runs/52741010256)，候选源提交 `ad9eac5f2a1191c2da495b4b62f5ee0bd92d3058`；可执行文件 SHA-256 `13522594f628e399c0e1df08f39ebc0020722a57ba621ad881be743d4eec72ff`。
- 原始 `result.json` SHA-256 `007fedffa5d6b42e3079022d40ba5d95ad7dee19771f7e20e293f7e166d91ce5`。原始报告和十个 PNG 保持 CI 下载字节不变；报告的 visualReview=pending 是采集时的状态，人工批准记录另存在 reference.json。
- 以前的 2026-10-18 已批准基准保留在 Git 历史（`ad9eac5:tests/baselines/approved/`），不是被自动覆盖或撤销审核。
- CI 环境由 win22 image 20261012.333.1 变为 20261213.394.1；Windows 10.0.20348、WebView2 UA Edg/131、视口、DPR、字体度量和合成 WAV 夹具一致。两个全窗对照未见布局退步；裁剪区 RGB 像素变化约 2.28%/2.92%，主要为文字边缘变化。旧环境与新环境仍标记 incompatible；不放宽兼容条件。
- 两个新场景的重复采集变化像素均为 0。

| 场景 | 裁剪区 | PNG SHA-256 |
| --- | --- | --- |
| songs-1180x760 | x=36, y=84, 1108×210 | `344d24c6a0f00d5c2a1756dcc2f82d42ca040e3fad5f95039c373a09e6b7c99f` |
| songs-920x620 | x=28, y=84, 864×210 | `ddfa462af59756ad680e2fa22c5aa547806886fa8780a93e61842ecfccd0b217` |

## 门禁边界

`reference.json` 固定 `perChannelTolerance=0`、`maxChangedPixelRatio=0`。仅兼容环境可比较，CPU 型号仍为报告信息；既有例外仅允许 runner 镜像版本标签变动且每个场景的 PNG 哈希和几何完全相同（比较仍验证实际 PNG 字节）。其他环境变化不自动改基准、也不判作通过。合成夹具为浅色主题、减少动态效果、两首模拟曲目（一首收藏）。实际采集并不证明所有 UI/主题/DPI/动态效果，也不代表真实听感、音频连续性、物理设备兼容或大曲库表现。性能指标仍是观察值，没有新的性能预算。

自比较（确认报告及采集 PNG 字节完整性、工具可执行；不能代替重新跑 CI）：

```powershell
npm run qa:compare-baselines -- --candidate tests/baselines/approved/result.json --reference tests/baselines/approved/reference.json --output .tmp/approved-baseline-self-check
```
