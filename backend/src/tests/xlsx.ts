import { strFromU8, unzipSync } from 'fflate';

export const XLSX_HEADER = ['Indicator', 'Virus total count', 'OTX Pulses', 'abuse_confidence', 'Abuse Domain', 'Sophos Detection'];

/** supertest body parser that keeps a binary response as a Buffer. */
export function binary(res: unknown, done: (err: Error | null, body: Buffer) => void) {
  const stream = res as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
  stream.on('end', () => done(null, Buffer.concat(chunks)));
}

export const sheetXmlOf = (file: Uint8Array) => strFromU8(unzipSync(file)['xl/worksheets/sheet1.xml']!);

/** The cells of the exported sheet, row by row, without the empty cells of merged title rows. */
export function sheetRows(file: Uint8Array): Array<Array<string | number>> {
  const text = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  return [...sheetXmlOf(file).matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map(([, row]) =>
    [...row!.matchAll(/<v>(.*?)<\/v>|<t [^>]*>(.*?)<\/t>/gs)].map(([, number, string]) =>
      number !== undefined ? Number(number) : text(string!),
    ),
  );
}
