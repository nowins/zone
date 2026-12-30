import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export async function openMusicMedia(trackId: string) {
  const token = await invoke<string>("music_media_open", { trackId });
  let released = false;
  return {
    url: convertFileSrc("music-" + token, "zone-audio"),
    touch: () => released ? Promise.resolve(false) : invoke<boolean>("music_media_touch", { token }).catch(() => false),
    release() {
      if (released) return;
      released = true;
      void invoke("music_media_close", { token }).catch(() => {});
    },
  };
}
