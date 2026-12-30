import { desktopCapturer, screen } from 'electron';

/**
 * Screen capture via Electron's desktopCapturer.
 * Returns a downscaled PNG data URL suitable for vision models,
 * plus the primary display geometry (for coordinate mapping).
 */

export interface Screenshot {
  dataUrl: string;
  width: number;
  height: number;
  display: { x: number; y: number; width: number; height: number; scaleFactor: number };
}

const MAX_DIM = 1568; // vision-model sweet spot; keeps payloads small

export function listDisplays(): { index: number; id: number; label: string; width: number; height: number; primary: boolean }[] {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((d, i) => ({
    index: i,
    id: d.id,
    label: d.label || `Display ${i + 1}`,
    width: d.bounds.width,
    height: d.bounds.height,
    primary: d.id === primary.id,
  }));
}

export async function captureScreen(displayIndex = 0): Promise<Screenshot> {
  const displays = screen.getAllDisplays();
  const display = displays[displayIndex] ?? screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: {
      width: Math.min(display.size.width * display.scaleFactor, MAX_DIM * 2),
      height: Math.min(display.size.height * display.scaleFactor, MAX_DIM * 2),
    },
  });

  // Pick the source whose thumbnail matches the primary display best.
  const source =
    sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
  if (!source) throw new Error('No screen source available for capture.');

  let image = source.thumbnail;
  // Downscale to MAX_DIM on the long edge.
  const { width, height } = image.getSize();
  const scale = Math.min(1, MAX_DIM / Math.max(width, height));
  if (scale < 1) {
    image = image.resize({
      width: Math.round(width * scale),
      height: Math.round(height * scale),
      quality: 'good',
    });
  }

  const size = image.getSize();
  return {
    dataUrl: image.toDataURL(),
    width: size.width,
    height: size.height,
    display: {
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      scaleFactor: display.scaleFactor,
    },
  };
}

/** Convert normalized 0–1000 coords (model space) to screen pixels. */
export function toPixels(nx: number, ny: number): { x: number; y: number } {
  const display = screen.getPrimaryDisplay();
  return {
    x: Math.round(display.bounds.x + (nx / 1000) * display.bounds.width),
    y: Math.round(display.bounds.y + (ny / 1000) * display.bounds.height),
  };
}
