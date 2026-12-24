import { join } from 'node:path';
import { createCanvas, GlobalFonts, SKRSContext2D } from '@napi-rs/canvas';
import { ClipCaptionStyle } from '@prisma/client';
import { isRightToLeft, TimedWord, visualOrder } from './captions';

const FONT_DIR = join(process.cwd(), 'assets', 'fonts');
const BOLD = 'Zeyoo Cairo Bold';
const BLACK = 'Zeyoo Cairo Black';

/** The strip captions are painted on, for a 1080-wide video; smaller previews scale it. */
export const CAPTION_STRIP = { width: 1080, height: 360 } as const;
const MARGIN = 60;
const LINE_GAP = 1.35;

interface Look {
  font: string;
  size: number;
  colour: string;
  spoken: string;
  outline: number;
  box: boolean;
}

const LOOKS: Record<Exclude<ClipCaptionStyle, 'NONE'>, Look> = {
  CLASSIC: { font: BOLD, size: 60, colour: '#fff', spoken: '#fff', outline: 0, box: true },
  BOLD: { font: BLACK, size: 84, colour: '#fff', spoken: '#fff', outline: 14, box: false },
  HIGHLIGHT: { font: BLACK, size: 80, colour: '#fff', spoken: '#FFD43B', outline: 14, box: false },
};

let fontsLoaded = false;

function loadFonts(): void {
  if (fontsLoaded) return;
  const loaded =
    GlobalFonts.registerFromPath(join(FONT_DIR, 'Cairo_700Bold.ttf'), BOLD) &&
    GlobalFonts.registerFromPath(join(FONT_DIR, 'Cairo_900Black.ttf'), BLACK);
  if (!loaded) throw new Error('The caption fonts are missing from assets/fonts.');
  fontsLoaded = true;
}

/**
 * Paints one caption line as a transparent PNG. The canvas shapes and joins Arabic letters;
 * words are placed one by one, right to left for Arabic, so the spoken one can be coloured.
 */
export function paintCaption(
  words: TimedWord[],
  style: Exclude<ClipCaptionStyle, 'NONE'>,
  spokenIndex: number | null,
): Buffer {
  loadFonts();
  const look = LOOKS[style];
  const canvas = createCanvas(CAPTION_STRIP.width, CAPTION_STRIP.height);
  const context = canvas.getContext('2d');
  const available = CAPTION_STRIP.width - MARGIN * 2;

  let size = look.size;
  let rows = wrap(context, words, look, size, available);
  while (size > 36 && (rows.length > 2 || rows.some((row) => row.width > available))) {
    size -= 4;
    rows = wrap(context, words, look, size, available);
  }
  const rowHeight = size * LINE_GAP;
  const top = (CAPTION_STRIP.height - rowHeight * rows.length) / 2;
  context.textBaseline = 'middle';
  context.textAlign = 'left';

  rows.forEach((row, rowIndex) => {
    const middle = top + rowHeight * (rowIndex + 0.5);
    let x = (CAPTION_STRIP.width - row.width) / 2;
    if (look.box) {
      context.fillStyle = 'rgba(0, 0, 0, 0.72)';
      context.beginPath();
      context.roundRect(x - 24, middle - rowHeight / 2, row.width + 48, rowHeight, 14);
      context.fill();
    }
    for (const index of row.order) {
      const { text } = words[index];
      context.direction = isRightToLeft(text) ? 'rtl' : 'ltr';
      if (look.outline > 0) {
        context.lineWidth = look.outline;
        context.lineJoin = 'round';
        context.strokeStyle = '#000';
        context.strokeText(text, x, middle);
      }
      context.fillStyle = index === spokenIndex ? look.spoken : look.colour;
      context.fillText(text, x, middle);
      x += context.measureText(text).width + row.space;
    }
  });
  return canvas.toBuffer('image/png');
}

/** The small mark in the corner of an export, when staff switch it on. */
export function paintWatermark(): Buffer {
  loadFonts();
  const canvas = createCanvas(220, 80);
  const context = canvas.getContext('2d');
  context.font = `44px "${BOLD}"`;
  context.textBaseline = 'middle';
  context.textAlign = 'center';
  context.shadowColor = 'rgba(0, 0, 0, 0.6)';
  context.shadowBlur = 8;
  context.fillStyle = 'rgba(255, 255, 255, 0.85)';
  context.fillText('zeyoo', 110, 40);
  return canvas.toBuffer('image/png');
}

/** A fully transparent strip, shown while nobody speaks. */
export function paintNothing(): Buffer {
  return createCanvas(CAPTION_STRIP.width, CAPTION_STRIP.height).toBuffer('image/png');
}

interface Row {
  /** Word indexes from left to right. */
  order: number[];
  width: number;
  space: number;
}

function wrap(
  context: SKRSContext2D,
  words: TimedWord[],
  look: Look,
  size: number,
  available: number,
): Row[] {
  context.font = `${size}px "${look.font}"`;
  const space = size * 0.28;
  const widths = words.map(({ text }) => context.measureText(text).width);
  const rows: number[][] = [[]];
  let used = 0;
  words.forEach((_, index) => {
    const row = rows[rows.length - 1];
    if (row.length > 0 && used + space + widths[index] > available) {
      rows.push([index]);
      used = widths[index];
    } else {
      row.push(index);
      used += (row.length > 1 ? space : 0) + widths[index];
    }
  });
  return rows.map((row) => ({
    order: visualOrder(row.map((index) => words[index].text)).map((position) => row[position]),
    width: row.reduce((sum, index) => sum + widths[index], 0) + space * (row.length - 1),
    space,
  }));
}
