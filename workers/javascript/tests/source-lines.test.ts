import JavascriptEventWorker from '../src';
import '../../../env-test';
import { SourceCodeLine } from '@hawk.so/types';

describe('JavascriptEventWorker.readSourceLines', () => {
  const readSourceLines = (source: string, line: number): SourceCodeLine[] => {
    const worker = new JavascriptEventWorker();
    const consumer = {
      sourceContentFor: jest.fn().mockReturnValue(source),
    };

    return (worker as any).readSourceLines(consumer, {
      source: 'src/example.ts',
      line,
      column: 0,
      name: null,
    });
  };

  it.each([1, 2, 3, 4, 5])('returns the first lines for an error on line %i', (errorLine) => {
    const source = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n');

    expect(readSourceLines(source, errorLine)).toEqual(
      Array.from({ length: errorLine + 5 }, (_, index) => ({
        line: index + 1,
        content: `line ${index + 1}`,
      }))
    );
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('preserves lines and line numbers for %s line endings', (_name, newline) => {
    const source = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].join(newline);

    expect(readSourceLines(source, 4)).toEqual([
      {
        line: 1,
        content: 'one',
      },
      {
        line: 2,
        content: 'two',
      },
      {
        line: 3,
        content: 'three',
      },
      {
        line: 4,
        content: 'four',
      },
      {
        line: 5,
        content: 'five',
      },
      {
        line: 6,
        content: 'six',
      },
      {
        line: 7,
        content: 'seven',
      },
    ]);
  });

  it('returns an eleven-line window around a line in the middle of a source file', () => {
    const source = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n');

    expect(readSourceLines(source, 12)).toEqual(
      Array.from({ length: 11 }, (_, index) => ({
        line: index + 7,
        content: `line ${index + 7}`,
      }))
    );
  });

  it('includes the final empty line when the source ends with a newline', () => {
    expect(readSourceLines('one\ntwo\n', 3)).toEqual([
      {
        line: 1,
        content: 'one',
      },
      {
        line: 2,
        content: 'two',
      },
      {
        line: 3,
        content: '',
      },
    ]);
  });

  it('returns no source code when the entire window falls past the end of the source', () => {
    expect(readSourceLines('one\ntwo', 10)).toEqual([]);
  });

  it('returns null when the source map has no embedded source content', () => {
    const worker = new JavascriptEventWorker();
    const consumer = { sourceContentFor: jest.fn().mockReturnValue(null) };

    expect((worker as any).readSourceLines(consumer, {
      source: 'src/example.ts',
      line: 1,
      column: 0,
      name: null,
    })).toBeNull();
  });
});
