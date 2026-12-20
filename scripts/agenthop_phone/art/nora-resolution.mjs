const maxPixels = 900_000;
const maxSide = 2048;

export function noraPixelRatio(width, height, devicePixelRatio) {
  // Supersample standard-density screens while capping the cost on large or HiDPI stages.
  return Math.min(
    Math.max(devicePixelRatio, 1.5),
    2,
    Math.sqrt(maxPixels / (width * height)),
    maxSide / Math.max(width, height),
  );
}
