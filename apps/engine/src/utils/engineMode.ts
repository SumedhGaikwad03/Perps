// Tracks whether the engine is replaying already-committed stream entries on crash recovery.
let replayMode = false;

export function isEngineReplayMode(): boolean {
  return replayMode;
}

export function setEngineReplayMode(enabled: boolean): void {
  replayMode = enabled;
}
