// GENERATED from the `*Args` interfaces in packages/timeline/src/ops.ts.
// Regenerate if those change; a missing op simply skips the check.
//
// Exists because ops take `unknown` and silently ignore keys they do not know.
// Two hours went into that during one editing session: `writeEffects` was sent
// an `effects` array (it takes add/update/remove) and wrote nothing while
// bumping the document version, and an import was sent `dir` instead of
// `path` and imported the entire tree. Both returned success.
export const OP_ARG_KEYS: Record<string, readonly string[]> = {
  rippleGap: ["start", "end"],
  detachAudio: ["itemId", "trackId"],
  applyCameraMove: ["itemId", "move", "intensity", "atSeconds"],
  addItem: ["item", "trackId"],
  moveItem: ["itemId", "start", "trackId"],
  splitItem: ["itemId", "time"],
  trimItem: ["itemId", "start", "end"],
  slipItem: ["itemId", "delta"],
  deleteItems: ["itemIds"],
  rippleDeleteItems: ["itemIds", "allTracks"],
  rippleInsertGap: ["trackId", "at", "duration"],
  cloneItem: ["itemId", "start", "trackId"],
  editItemProperties: ["itemId", "patch"],
  setTransform: ["itemId", "transform"],
  setLayout: ["itemId", "anchor", "box"],
  writeKeyframes: ["itemId", "keyframes", "mode"],
  writeEffects: ["itemId", "add", "update", "remove"],
  setMask: ["itemId", "mask"],
  removeMask: ["itemId"],
  setTimeRemap: ["itemId", "timeRemap"],
  setVolume: ["itemId", "volume"],
  resizeCanvas: ["width", "height", "fps"],
  setCaptionItems: ["itemId", "words", "style"],
  addTrack: ["kind", "index", "id", "name"],
  setTrackProps: ["trackId", "name", "muted", "hidden", "locked"],
  removeRanges: ["itemId", "ranges"],
  setReferenceVideo: ["assetId"],
  setProjectStyle: ["style"],
  setBlendMode: ["itemId", "blendMode"],
  setTransition: ["itemId", "edge", "transition"],
  setProjectPersona: ["personaId"],
  setProjectBrandKit: ["brandKitId", "style"],
  addMarker: ["time", "label", "color", "id"],
  renameMarker: ["markerId", "label"],
  moveMarker: ["markerId", "time"],
  deleteMarker: ["markerId"],
};
