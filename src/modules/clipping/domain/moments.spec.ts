import { overlapShare, PickedMoment, toChunks, toClips, toLines } from './moments';

const word = (text: string, start: number, end: number) => ({ text, start, end });

/** Lines of ten seconds each, back to back. */
const lines = Array.from({ length: 12 }, (_, index) => ({
  text: `Line ${index}.`,
  start: index * 10,
  end: index * 10 + 9.5,
}));

const moment = (fromLine: number, toLine: number, score = 50): PickedMoment => ({
  fromLine,
  toLine,
  hook: 'Hook',
  reason: 'Reason',
  postCaption: 'Caption',
  score,
});

describe('toLines', () => {
  it('ends a line at the end of a sentence, Arabic question marks included', () => {
    const result = toLines([word('كيف', 0, 0.4), word('بدأت؟', 0.5, 1), word('ابدأ.', 1.1, 1.5)]);
    expect(result).toEqual([
      { text: 'كيف بدأت؟', start: 0, end: 1 },
      { text: 'ابدأ.', start: 1.1, end: 1.5 },
    ]);
  });

  it('ends a line at a pause when there is no punctuation', () => {
    expect(toLines([word('one', 0, 0.4), word('two', 2, 2.4)])).toHaveLength(2);
  });
});

describe('toChunks', () => {
  it('keeps the number of the first line of each part', () => {
    const chunks = toChunks(lines, 100);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flatMap((chunk) => chunk.lines)).toEqual(lines);
    expect(lines[chunks[1].first]).toBe(chunks[1].lines[0]);
  });
});

describe('toClips', () => {
  it('returns whole lines of 15 to 60 seconds, best first', () => {
    const clips = toClips(lines, [moment(0, 1, 40), moment(4, 6, 90)], []);
    expect(clips.map(({ fromLine }) => fromLine)).toEqual([4, 0]);
    for (const { start, end } of clips) {
      expect(end - start).toBeGreaterThanOrEqual(15);
      expect(end - start).toBeLessThanOrEqual(60.5);
    }
  });

  it('extends a moment that is too short and shortens one that is too long', () => {
    const [short] = toClips(lines, [moment(0, 0)], []);
    expect(short.end).toBeGreaterThan(19);
    const [long] = toClips(lines, [moment(0, 11)], []);
    expect(long.end - long.start).toBeLessThanOrEqual(60.5);
  });

  it('drops moments that overlap a better one or one already posted', () => {
    expect(toClips(lines, [moment(0, 2, 90), moment(1, 2, 80)], [])).toHaveLength(1);
    expect(toClips(lines, [moment(0, 2)], [{ start: 0, end: 25 }])).toHaveLength(0);
  });

  it('ignores line numbers that do not exist', () => {
    expect(toClips(lines, [moment(50, 52), moment(3, 1)], [])).toHaveLength(0);
  });
});

describe('overlapShare', () => {
  it('measures against the shorter range', () => {
    expect(overlapShare({ start: 0, end: 60 }, { start: 50, end: 70 })).toBe(0.5);
    expect(overlapShare({ start: 0, end: 10 }, { start: 20, end: 30 })).toBe(0);
  });
});
