import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "../app/viewRequests.js";
import { Button } from "../components/Button";
import { Dialog } from "../components/Dialog";

type IdentityConflict = {
  trackId: string; token: string; path: string;
  oldTitle: string; oldArtist: string; candidateTitle: string; candidateArtist: string;
};

export function MusicIdentityConflicts({ isScanning, trackCount, onRescan }: {
  isScanning: boolean; trackCount: number; onRescan: () => void | Promise<void>;
}) {
  const [items, setItems] = useState<IdentityConflict[]>([]);
  const [choice, setChoice] = useState<{ item: IdentityConflict; same: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (isScanning || busy) return;
    let cancelled = false;
    void invoke<IdentityConflict[]>("music_list_identity_conflicts").then(value => {
      if (!cancelled) setItems(value);
    }).catch(() => { if (!cancelled) setNotice("无法读取待确认曲目，请重新扫描后重试。"); });
    return () => { cancelled = true; };
  }, [isScanning, busy, trackCount, refresh]);

  async function resolve() {
    if (!choice || busy || isScanning) return;
    const { item, same } = choice;
    setBusy(true);
    setNotice("");
    try {
      await invoke<string>("music_resolve_identity_conflict", { trackId: item.trackId, token: item.token, sameRecording: same });
      setItems(previous => previous.filter(value => value.token !== item.token));
      setChoice(null);
      await onRescan();
    } catch {
      // A stale token, changed file or unexpected decoder failure never
      // authorizes an adoption. Require a fresh inspection before retrying.
      setChoice(null);
      setNotice("未能确认这首曲目。文件可能已发生变化，请重新扫描并核对后再试。");
    } finally { setBusy(false); setRefresh(value => value + 1); }
  }

  if (items.length === 0 && !notice && !choice) return null;
  return <section className="settings-library" aria-labelledby="identity-conflicts-heading">
    <header className="settings-section-heading"><div>
      <h2 id="identity-conflicts-heading">待确认的曲目{items.length > 0 ? ` (${items.length})` : ""}</h2>
      <p>文件内容发生变化，无法可靠确认是否为原来的录音。原有收藏、播放记录和统计已保留。</p>
    </div></header>
    <div className="folder-list" aria-live="polite">
      {items.map(item => <div className="folder-row identity-conflict-row" key={item.token}>
        <div className="folder-row-copy">
          <strong>原曲目：{item.oldArtist} · {item.oldTitle}</strong>
          <span>当前文件：{item.candidateArtist} · {item.candidateTitle}</span>
          <span title={item.path}>{item.path}</span>
        </div>
        <div className="identity-conflict-actions">
          <Button size="sm" disabled={busy || isScanning} onClick={() => { setNotice(""); setChoice({ item, same: false }); }}>作为新曲目接纳</Button>
          <Button size="sm" variant="ghost" disabled={busy || isScanning} onClick={() => { setNotice(""); setChoice({ item, same: true }); }}>确认是同一录音</Button>
        </div>
      </div>)}
    </div>
    {notice && <p role="alert">{notice}</p>}
    {choice && createPortal(<Dialog titleId="confirm-music-identity" kicker="音乐资料库" title={choice.same ? "确认是同一录音？" : "把当前文件作为新曲目？"}
      busy={busy} onCancel={() => setChoice(null)} onSubmit={event => { event.preventDefault(); void resolve(); }}
      actions={<><Button variant="ghost" disabled={busy} onClick={() => setChoice(null)}>取消</Button><Button variant="primary" type="submit" disabled={isScanning} busy={busy}>确认</Button></>}>
      <p>{choice.same ? "只有在你确定它是同一录音时才这样做。曲目身份以及原有收藏、历史和统计会继续保留；这是你的确认，不是系统自动识别。" : "当前文件将成为独立的新曲目。原曲目的收藏、播放历史和统计仍属于原曲目，不会转移。"}</p>
      <p>{choice.item.candidateArtist} · {choice.item.candidateTitle}</p>
    </Dialog>, document.body)}
  </section>;
}
