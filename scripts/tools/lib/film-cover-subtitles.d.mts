interface Sidecar {
  dir: string;
  srt: string;
  ass: string;
  manifest: string | null;
  timelineOk: boolean;
}
export function offsetFilmSubtitles(input: {
  sidecar: Sidecar;
  introSeconds: number;
  master: string;
  quality: import("../generation-quality.mjs").GenerationLifecycle;
}): { sidecar: Sidecar; persistentText: object | null };
