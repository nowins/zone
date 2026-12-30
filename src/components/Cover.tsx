import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { CoverAccessContext } from "../app/coverAccess";
import { initials } from "../utils/music";
import { cancelPodcastNetworkRequest, isPodcastArtworkProtocol, newPodcastNetworkRequestId, podcastProtocolRequestUrl } from "../utils/podcastNetwork.js";

/**
 * The one artwork renderer. artPath is a local file routed through
 * convertFileSrc; src is an already-resolved URL (e.g. proxied podcast
 * artwork). Default chrome is the music cover classes with the
 * accent-index gradient placeholder; pass className to bring a context's
 * own surface classes and fallback to replace the initials placeholder -
 * podcast artwork uses both.
 */
export function Cover({
  artPath,
  src,
  label,
  size = "large",
  index = 0,
  className,
  fallback,
}: {
  artPath?: string | null;
  src?: string | null;
  label: string;
  size?: "mini" | "large";
  index?: number;
  className?: string;
  fallback?: ReactNode;
}) {
  const resolvedClassName = className ?? (size === "mini" ? "mini-cover" : "cover");
  const access = useContext(CoverAccessContext);
  const observe = useCallback((notify: () => void) => {
    if (src || !artPath || access.peek(artPath)) return () => {};
    let active = true;
    void access.resolve(artPath).then(() => { if (active) notify(); });
    return () => { active = false; };
  }, [access, artPath, src]);
  const read = () => src ?? (artPath ? access.peek(artPath) : null);
  const baseSrc = useSyncExternalStore(observe, read, read);
  const [scopedSrc, setScopedSrc] = useState<{ base: string; url: string } | null>(null);
  const controlledArtwork = isPodcastArtworkProtocol(baseSrc);
  useEffect(() => {
    if (!controlledArtwork || !baseSrc) return;
    const requestId = newPodcastNetworkRequestId();
    setScopedSrc({ base: baseSrc, url: podcastProtocolRequestUrl(baseSrc, requestId) });
    return () => { void cancelPodcastNetworkRequest(requestId).catch(() => {}); };
  }, [baseSrc, controlledArtwork]);
  const imageSrc = controlledArtwork
    ? scopedSrc?.base === baseSrc ? scopedSrc.url : null
    : baseSrc;

  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    setFailedSrc(null);
  }, [imageSrc]);

  const showImage = Boolean(imageSrc) && failedSrc !== imageSrc;

  return (
    <div className={resolvedClassName} data-cover-ready={(baseSrc || artPath) && (!imageSrc || failedSrc === imageSrc) ? "false" : undefined}
      style={{ "--accent-index": index % 6 } as CSSProperties}>
      {showImage && imageSrc ? (
        <img
          key={imageSrc}
          ref={imageRef}
          src={imageSrc}
          alt=""
          draggable={false}
          onError={event => {
            // A detached request must not fail (or resurrect) its replacement.
            if (event.currentTarget === imageRef.current) setFailedSrc(imageSrc);
          }}
        />
      ) : fallback ?? <span>{initials(label)}</span>}
    </div>
  );
}
