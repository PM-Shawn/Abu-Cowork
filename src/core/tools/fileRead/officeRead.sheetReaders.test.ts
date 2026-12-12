import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import * as XLSX from 'xlsx';
import type { ToolExecutionContext } from '@/types';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { readOfficeManifest } from './officeManifest';
import { readOffice, readWorkbookSheets, sheetJsRows } from './officeRead';
import { readSheetRows, SheetStructureError, SheetUnreadableError } from './sheetRows';

// The XML reader is the real one unless a test makes it throw.
vi.mock('./sheetRows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sheetRows')>();
  return { ...actual, readSheetRows: vi.fn(actual.readSheetRows) };
});

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

/** A workbook SheetJS wrote (so every other part is as a producer writes it) with the sheet's XML replaced. */
function workbook(sheetXml: string, sharedStrings: readonly string[] = []): Uint8Array {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['placeholder']]), 'S');
  const entries = unzipSync(new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx', bookSST: true }) as ArrayBuffer));
  entries['xl/worksheets/sheet1.xml'] = strToU8(`<worksheet xmlns="${MAIN}">${sheetXml}</worksheet>`);
  entries['xl/sharedStrings.xml'] = strToU8(`<sst xmlns="${MAIN}">${sharedStrings.map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`);
  return zipSync(entries);
}

function xmlRows(bytes: Uint8Array): string[][] {
  const entries = unzipSync(bytes);
  const manifest = readOfficeManifest(entries)!;
  return readSheetRows(entries, manifest.sheets ?? [], manifest.sharedStrings, 500)[0].rows;
}

async function bothReaders(bytes: Uint8Array): Promise<{ xml: string[][]; sheetJs: string[][] }> {
  return { xml: xmlRows(bytes), sheetJs: (await sheetJsRows(bytes))[0].rows };
}

const contextFor = (bytes: Uint8Array): ToolExecutionContext => ({
  files: { readFile: vi.fn().mockResolvedValue(bytes), runProcessor: vi.fn() } as unknown as ToolFileAccess,
  supportsVision: false,
});
const params = { pages: null, region: null, rotate: 0 as const, imageIndex: null, textOffset: 0 };

async function textOfRead(bytes: Uint8Array): Promise<string> {
  const outcome = await readOffice('/d/book.xlsx', params, contextFor(bytes));
  if (outcome.kind !== 'done' || typeof outcome.result !== 'string') throw new Error('expected a text result');
  return outcome.result;
}

/** The row of the review: 123, true, false, 'alpha' and a #DIV/0! cell. */
const REVIEW_ROW = '<row r="1"><c r="A1"><v>123</v></c><c r="B1" t="b"><v>1</v></c><c r="C1" t="b"><v>0</v></c><c r="D1" t="s"><v>0</v></c><c r="E1" t="e"><v>#DIV/0!</v></c></row>';

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('./sheetRows')>('./sheetRows');
  vi.mocked(readSheetRows).mockReset().mockImplementation(actual.readSheetRows);
});

describe('the two readers of a workbook show the same values', () => {
  it('for a number, both booleans, a string and an error cell', async () => {
    const { xml, sheetJs } = await bothReaders(workbook(`<sheetData>${REVIEW_ROW}</sheetData>`, ['alpha']));
    expect(xml).toEqual([['123', 'TRUE', 'FALSE', 'alpha', '#DIV/0!']]);
    expect(sheetJs).toEqual(xml);
  });

  it('for every cell type the XML reader has a rule for, with and without a formula', async () => {
    const cells = [
      '<c r="A1" t="n"><v>1E3</v></c>', '<c r="B1"><v>0.1</v></c>', '<c r="C1" s="1"><v>45000</v></c>',
      '<c r="D1" t="b"><f>TRUE()</f><v>1</v></c>', '<c r="E1" t="b"><v>true</v></c>', '<c r="F1" t="b"><v>0</v></c>',
      '<c r="G1" t="e"><f>1/0</f><v>#DIV/0!</v></c>', '<c r="H1" t="e"><v>#N/A</v></c>', '<c r="I1" t="e"><v>#NAME?</v></c>',
      '<c r="J1" t="e"><v>#REF!</v></c>', '<c r="K1" t="e"><v>#VALUE!</v></c>', '<c r="L1" t="e"><v>#NUM!</v></c>', '<c r="M1" t="e"><v>#NULL!</v></c>',
      '<c r="N1" t="str"><f>A1&amp;"x"</f><v>1000x</v></c>', '<c r="O1" t="inlineStr"><is><t>inline</t></is></c>', '<c r="P1" t="s"><v>1</v></c>',
      '<c r="Q1"><f>1/0</f></c>', '<c r="R1" t="s"><v>0</v></c>',
    ];
    const { xml, sheetJs } = await bothReaders(workbook(`<sheetData><row r="1">${cells.join('')}</row></sheetData>`, ['alpha', '乙 &amp; 丙']));
    expect(xml).toEqual([[
      '1000', '0.1', '45000', 'TRUE', 'TRUE', 'FALSE', '#DIV/0!', '#N/A', '#NAME?', '#REF!', '#VALUE!', '#NUM!', '#NULL!',
      '1000x', 'inline', '乙 & 丙', '', 'alpha',
    ]]);
    expect(sheetJs).toEqual(xml);
  });

  it('for a boolean cell holding each spelling: only `1` and `true` are true to both, `TRUE` (no xsd:boolean) is false', async () => {
    const cells = ['true', '1', 'TRUE', 'True', 'false', '0', 'FALSE'].map((v, i) => `<c r="${'ABCDEFG'[i]}1" t="b"><v>${v}</v></c>`);
    const { xml, sheetJs } = await bothReaders(workbook(`<sheetData><row r="1">${cells.join('')}</row></sheetData>`));
    expect(xml).toEqual([['TRUE', 'TRUE', 'FALSE', 'FALSE', 'FALSE', 'FALSE', 'FALSE']]);
    expect(sheetJs).toEqual(xml);
  });

  it.each([
    ['its true range', '<dimension ref="C3:D5"/>'],
    ['a range from A1', '<dimension ref="A1:D5"/>'],
    ['no range', ''],
  ])('for a sheet whose data starts at C3 and declares %s: columns from A, rows from the first with a value', async (_label, dimension) => {
    const data = '<row r="3"><c r="C3"><v>1</v></c><c r="D3" t="b"><v>1</v></c></row><row r="5"><c r="D5" t="e"><v>#N/A</v></c></row>';
    const { xml, sheetJs } = await bothReaders(workbook(`${dimension}<sheetData>${data}</sheetData>`));
    expect(xml).toEqual([['', '', '1', 'TRUE'], [], ['', '', '', '#N/A']]);
    expect(sheetJs).toEqual(xml);
  });
});

describe('formula cells whose result is empty text add no rows', () => {
  const HEAD = '<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>'
    + '<row r="2"><c r="A2" t="inlineStr"><is><t>alpha</t></is></c><c r="B2"><v>10</v></c></row>'
    + '<row r="3"><c r="A3" t="inlineStr"><is><t>beta</t></is></c><c r="B3"><v>20</v></c></row>';
  const DATA = [['Name', 'Amount'], ['alpha', '10'], ['beta', '20']];

  // Excel writes a formula whose result is "" as a string cell with an empty value.
  it.each([700, 300])('written by hand the way Excel writes them: =IF(A{n}="","",A{n}) in B4:B%i', async (last) => {
    const formulas = Array.from({ length: last - 3 }, (_, i) => i + 4)
      .map((n) => `<row r="${n}"><c r="B${n}" t="str"><f>IF(A${n}="","",A${n})</f><v></v></c></row>`).join('');
    const bytes = workbook(`<sheetData>${HEAD}${formulas}</sheetData>`);
    const entries = unzipSync(bytes);
    const manifest = readOfficeManifest(entries)!;
    expect(readSheetRows(entries, manifest.sheets ?? [], manifest.sharedStrings, 500)[0]).toEqual({ name: 'S', rows: DATA, totalRows: 3 });
    expect((await sheetJsRows(bytes))[0].rows).toEqual(DATA);
    const text = await textOfRead(bytes);
    expect(text).toContain("Sheets: 'S' 3 rows × 2 columns.");
    expect(text).toContain('=== Sheet: S ===\nName\tAmount\nalpha\t10\nbeta\t20');
    expect(text).not.toMatch(/left out|more rows omitted/);
  });

  // Made with openpyxl 3.1.5 (the bundled Python's), which saves a formula with an empty <v>:
  //   ws.append(['Name', 'Amount']); ws.append(['alpha', 10]); ws.append(['beta', 20])
  //   for n in range(4, 701): ws[f'B{n}'] = f'=IF(A{n}="","",A{n})'
  // in a sheet titled "Data".
  it('in a workbook openpyxl wrote with =IF(A{n}="","",A{n}) in B4:B700', async () => {
    const bytes = new Uint8Array(readFileSync(join(__dirname, '__fixtures__', 'formula-blanks.xlsx')));
    const sheet = unzipSync(bytes)['xl/worksheets/sheet1.xml'];
    expect(new TextDecoder().decode(sheet)).toContain('<row r="700"><c r="B700"><f>IF(A700="","",A700)</f><v></v></c></row>');
    expect((await sheetJsRows(bytes))[0].rows).toEqual(DATA);
    const text = await textOfRead(bytes);
    expect(text).toContain("Sheets: 'Data' 3 rows × 2 columns.");
    expect(text).toContain('=== Sheet: Data ===\nName\tAmount\nalpha\t10\nbeta\t20');
    expect(text).not.toMatch(/left out|more rows omitted/);
  });
});

describe('readWorkbookSheets: which errors of the XML reader go to SheetJS', () => {
  const bytes = workbook(`<sheetData>${REVIEW_ROW}</sheetData>`, ['alpha']);
  const read = () => {
    const entries = unzipSync(bytes);
    return readWorkbookSheets(entries, readOfficeManifest(entries)!, bytes);
  };
  const line = '=== Sheet: S ===\n123\tTRUE\tFALSE\talpha\t#DIV/0!';

  it('shows the same sheet text whether the XML reader or SheetJS read the workbook', async () => {
    const fromXml = await read();
    expect(fromXml.map((sheet) => sheet.text)).toEqual([line]);
    vi.mocked(readSheetRows).mockImplementation(() => { throw new SheetStructureError('xl/worksheets/sheet1.xml', 'a cell of type "zz" has no rule here'); });
    const fromSheetJs = await read();
    expect(readSheetRows).toHaveBeenCalledTimes(2);
    expect(fromSheetJs).toEqual(fromXml);
  });

  it('throws any other error instead of reading the workbook a second way', async () => {
    vi.mocked(readSheetRows).mockImplementation(() => { throw new TypeError('rowCells.push is not a function'); });
    await expect(read()).rejects.toThrow(new TypeError('rowCells.push is not a function'));
    // readOffice does not turn it into a result of its own either.
    await expect(readOffice('/d/book.xlsx', params, contextFor(bytes))).rejects.toThrow(new TypeError('rowCells.push is not a function'));
  });

  it('throws a sheet too large to build, which read_file reports in that error\'s words', async () => {
    vi.mocked(readSheetRows).mockImplementation(() => { throw new SheetUnreadableError('S', 'it holds more cells than a read can build'); });
    await expect(read()).rejects.toThrow(SheetUnreadableError);
    expect(await textOfRead(bytes)).toBe('Error reading Excel file: The sheet "S" could not be read: it holds more cells than a read can build.');
  });
});

describe('a read of a workbook the XML reader hands to SheetJS', () => {
  it('shows an ISO 8601 date cell as its serial number and the other cells as the XML reader shows them', async () => {
    const usual = await textOfRead(workbook(`<sheetData>${REVIEW_ROW}</sheetData>`, ['alpha']));
    const withDate = await textOfRead(workbook(`<sheetData>${REVIEW_ROW.replace('</row>', '<c r="F1" t="d"><v>2024-01-15T00:00:00Z</v></c></row>')}</sheetData>`, ['alpha']));
    expect(usual).toContain('\n123\tTRUE\tFALSE\talpha\t#DIV/0!');
    expect(withDate).toContain('\n123\tTRUE\tFALSE\talpha\t#DIV/0!\t45306');
  });

  it('says so when SheetJS could not parse a sheet, instead of showing it empty', async () => {
    // A shared-string index past the table: SheetJS fails on the sheet and drops it without an error.
    const bytes = workbook(`<sheetData>${REVIEW_ROW.replace('</row>', '<c r="F1" t="s"><v>9</v></c></row>')}</sheetData>`, ['alpha']);
    await expect(sheetJsRows(bytes)).rejects.toThrow('The sheet "S" could not be read: the spreadsheet parser failed on its contents.');
  });
});
