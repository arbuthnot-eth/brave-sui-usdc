import { renderSVG } from 'uqr';

/** Self-contained SVG QR (no network, no CDN). */
export function qrSvg(text: string, pixelSize = 6): string {
  return renderSVG(text, {
    ecc: 'M',
    pixelSize,
    whiteColor: '#ffffff',
    blackColor: '#070b14',
    border: 2,
  });
}
