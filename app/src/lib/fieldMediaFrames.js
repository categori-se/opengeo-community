import {cameraSha256} from "./cameraEvidence.js";
const check = (condition, message) => {if (!condition) throw Error(message);};

/** Positive clockOffsetSeconds converts the media clock to the track's UTC clock. */
export function locateFieldMediaFrame({trackPoints, capturedAt, clockOffsetSeconds, maxGapSeconds}) {
  check(Array.isArray(trackPoints) && trackPoints.length <= 100000, "Use a bounded time-stamped track.");
  const zoned = value => typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
  check(zoned(capturedAt) && Number.isFinite(clockOffsetSeconds), "Declare capture time with timezone and clock offset.");
  check(Number.isFinite(maxGapSeconds) && maxGapSeconds > 0, "Declare the largest acceptable positioning gap.");
  const target = Date.parse(capturedAt) + clockOffsetSeconds * 1000;
  let previous = null;
  for (const point of trackPoints) {
    const time = Date.parse(point.time), coordinates = point.coordinates;
    check(zoned(point.time) && Array.isArray(coordinates) && coordinates.length === 2 && coordinates.every(Number.isFinite) && Math.abs(coordinates[0]) <= 180 && Math.abs(coordinates[1]) <= 90, "Track samples need zoned times and geographic coordinates.");
    check(point.accuracyMeters == null || Number.isFinite(point.accuracyMeters) && point.accuracyMeters >= 0, "Track accuracy must be nonnegative or unknown.");
    check(!previous || time > previous.time, "Track timestamps must increase; split repeat visits or discontinuous tracks first.");
    if (time === target) return {position: {type: "Point", coordinates: [...coordinates]}, time: new Date(target).toISOString(),
      accuracyMeters: point.accuracyMeters ?? null, method: "exact-track-sample", clockOffsetSeconds};
    if (previous && previous.time < target && target < time) {
      if ((time - previous.time) / 1000 > maxGapSeconds || previous.point.segmentId !== point.segmentId) return {position: null, reason: "track-gap", time: new Date(target).toISOString(), clockOffsetSeconds};
      const fraction = (target - previous.time) / (time - previous.time);
      const longitudeDifference = ((coordinates[0] - previous.point.coordinates[0] + 540) % 360) - 180;
      const longitude = ((previous.point.coordinates[0] + fraction * longitudeDifference + 540) % 360) - 180;
      return {position: {type: "Point", coordinates: [longitude, previous.point.coordinates[1] + fraction * (coordinates[1] - previous.point.coordinates[1])]},
        time: new Date(target).toISOString(), accuracyMeters: null, method: "linear-track-interpolation-uncalibrated", clockOffsetSeconds,
        uncertainty: "Interpolated between track samples; positional accuracy is not established."};
    }
    previous = {time, point};
  }
  return {position: null, reason: "outside-track-time", time: new Date(target).toISOString(), clockOffsetSeconds};
}

/** Manual opaque masks on a local photo or explicitly selected video frame. Originals are never changed. */
export async function redactFieldMediaFrame({blob, sha256, kind, frameOffsetSeconds = 0, rectangles = [], signal}) {
  check(blob instanceof Blob && blob.size > 0 && blob.size <= 64 * 1024 * 1024, "Choose a local media file of at most 64 MiB.");
  check(["photo", "video"].includes(kind) && Number.isFinite(frameOffsetSeconds) && frameOffsetSeconds >= 0, "Choose a photo or a nonnegative video-frame offset.");
  check(kind === "video" || frameOffsetSeconds === 0, "A photo has no video-frame offset.");
  check(Array.isArray(rectangles) && rectangles.length <= 64, "At most 64 manual masks are supported.");
  check(await cameraSha256(blob) === sha256, "The original media checksum differs.");
  check(!signal?.aborted, "Frame extraction was cancelled.");
  let image, video, url;
  try {
    if (kind === "photo") image = await createImageBitmap(blob);
    else {
      video = document.createElement("video"); video.preload = "metadata"; video.muted = true;
      url = URL.createObjectURL(blob); video.src = url;
      await mediaEvent(video, "loadedmetadata", signal);
      check(Number.isFinite(video.duration) && frameOffsetSeconds < video.duration, "The selected frame is outside this video.");
      video.currentTime = frameOffsetSeconds; await mediaEvent(video, "seeked", signal);
    }
    const width = image?.width ?? video.videoWidth, height = image?.height ?? video.videoHeight;
    check(width > 0 && height > 0 && width * height <= 16000000, "The frame exceeds the 16-million-pixel limit.");
    const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
    const context = canvas.getContext("2d"); check(context, "This browser cannot extract a local frame.");
    context.drawImage(image ?? video, 0, 0, width, height); context.fillStyle = "#000000";
    for (const rectangle of rectangles) {
      check(rectangle && ["x", "y", "width", "height"].every(key => Number.isInteger(rectangle[key])) && rectangle.x >= 0 && rectangle.y >= 0 && rectangle.width > 0 && rectangle.height > 0 && rectangle.x + rectangle.width <= width && rectangle.y + rectangle.height <= height, "Manual masks must be positive pixel rectangles inside the frame.");
      context.fillRect(rectangle.x, rectangle.y, rectangle.width, rectangle.height);
    }
    check(!signal?.aborted, "Frame extraction was cancelled.");
    const derivative = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    check(derivative && derivative.size <= 64 * 1024 * 1024, "The derived PNG exceeds its output limit.");
    return {blob: derivative, sha256: await cameraSha256(derivative), mimeType: "image/png", width, height,
      lineage: {sourceSha256: sha256, method: "local-canvas-frame-with-opaque-masks", frameOffsetSeconds, rectangles: structuredClone(rectangles), embeddedMetadata: "removed"},
      disclosureReview: {status: "pending", faceReview: "pending", plateReview: "pending", locationReview: "pending"}};
  } finally {image?.close(); if (video) {video.pause(); video.removeAttribute("src"); video.load();} if (url) URL.revokeObjectURL(url);}
}
function mediaEvent(media, name, signal) {
  return new Promise((resolve, reject) => {
    const finish = error => {clearTimeout(timer); media.removeEventListener(name, success); media.removeEventListener("error", failure); signal?.removeEventListener("abort", abort); error ? reject(error) : resolve();};
    const success = () => finish(), failure = () => finish(Error("The browser could not decode this media.")), abort = () => finish(Error("Frame extraction was cancelled."));
    const timer = setTimeout(() => finish(Error("Local media decoding reached its ten-second limit.")), 10000);
    media.addEventListener(name, success, {once: true}); media.addEventListener("error", failure, {once: true}); signal?.addEventListener("abort", abort, {once: true});
    if (signal?.aborted) abort();
  });
}
