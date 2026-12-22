import { strToU8, zipSync } from 'fflate';
import type { IndicatorType } from '../parser/types.js';
import type { ItemView, ResultView } from './resultViews.js';

/**
 * The Excel export: one sheet with a blue header and the indicators grouped under a grey title row per kind.
 * The layout is fixed, so the few XML parts a workbook needs are written directly.
 */

type Cell = string | number;

/** Indexes into `cellXfs` in STYLES_XML. */
const STYLE = { headerLeft: 1, header: 2, section: 3, left: 4, center: 5, percent: 6 } as const;

const COLUMNS = [
  { title: 'Indicator', width: 66.7265625, style: STYLE.left },
  { title: 'Virus total count', width: 14.54296875, style: STYLE.center },
  { title: 'OTX Pulses', width: 9.81640625, style: STYLE.center },
  { title: 'abuse_confidence', width: 15.6328125, style: STYLE.percent },
  { title: 'Abuse Domain', width: 25.36328125, style: STYLE.left },
  { title: 'Sophos Detection', width: 16.26953125, style: STYLE.center },
] as const;

/** In this order. Kinds with no indicators are left out. */
const SECTIONS: ReadonlyArray<{ title: string; types: readonly IndicatorType[] }> = [
  { title: 'IP ADDRESSES', types: ['ipv4', 'ipv6'] },
  { title: 'DOMAINS', types: ['domain'] },
  { title: 'URLS', types: ['url'] },
  { title: 'FILE HASHES', types: ['md5', 'sha1', 'sha256'] },
];

/** Shown where a provider does not cover the indicator or has no result for it. */
const NO_VALUE = 'N/A';

/** Malicious and total engines, e.g. `4 / 92`. */
function virusTotalCount(vt?: ResultView): string {
  const d = vt?.detections;
  return d?.total ? `${d.malicious} / ${d.total}` : NO_VALUE;
}

/** The OTX pulse count: 0 when OTX has no record of the indicator. */
function otxPulses(otx?: ResultView): Cell {
  if (otx?.status !== 'completed') return NO_VALUE;
  const pulses = otx.metrics?.pulses;
  if (typeof pulses === 'number') return pulses;
  return otx.outcome === 'not_found' ? 0 : NO_VALUE;
}

/** Same reading as the results table: Sophos is only recorded for malicious results, anything else analysed is Clean. */
function sophosDetection(vt?: ResultView): string {
  if (vt?.metrics?.sophos) return String(vt.metrics.sophos);
  return vt?.detections?.total && vt.verdict !== 'malicious' ? 'Clean' : NO_VALUE;
}

function itemCells(item: ItemView): Cell[] {
  const { virustotal: vt, otx, abuseipdb: abuse } = item.results;
  return [
    item.value,
    virusTotalCount(vt),
    otxPulses(otx),
    abuse?.abuseConfidence ?? NO_VALUE,
    // The domain AbuseIPDB associates with the IP (its owner's domain), when it has one.
    String(abuse?.metrics?.domain || NO_VALUE),
    sophosDetection(vt),
  ];
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_NS = 'http://schemas.openxmlformats.org/package/2006';

function escapeXml(s: string): string {
  return (
    s
      // Control characters and lone surrogates are not allowed in XML; Excel refuses to open a file that has them.
      .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
  );
}

/** Text is always stored as text, so a value such as `=1+1` can never run as a formula. */
function cellXml(ref: string, value: Cell | undefined, style: number): string {
  if (value === undefined) return `<c r="${ref}" s="${style}"/>`;
  if (typeof value === 'number') return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
}

function sheetXml(items: ItemView[]): string {
  const rows: string[] = [];
  const merges: string[] = [];
  const addRow = (values: Cell[], styleOf: (column: number) => number) => {
    const n = rows.length + 1;
    rows.push(`<row r="${n}">${COLUMNS.map((_, i) => cellXml(`${'ABCDEF'[i]}${n}`, values[i], styleOf(i))).join('')}</row>`);
    return n;
  };

  addRow(
    COLUMNS.map((c) => c.title),
    (i) => (i === 0 ? STYLE.headerLeft : STYLE.header),
  );
  for (const { title, types } of SECTIONS) {
    const section = items.filter((i) => types.includes(i.type));
    if (!section.length) continue;
    const n = addRow([`${title}  (${section.length})`], () => STYLE.section);
    merges.push(`<mergeCell ref="A${n}:F${n}"/>`);
    for (const item of section) {
      const cells = itemCells(item);
      // N/A in the percent column is plain text.
      addRow(cells, (i) => (COLUMNS[i]!.style === STYLE.percent && cells[i] === NO_VALUE ? STYLE.center : COLUMNS[i]!.style));
    }
  }

  const cols = COLUMNS.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join('');
  return (
    `${XML}<worksheet xmlns="${MAIN_NS}"><dimension ref="A1:F${rows.length}"/>` +
    `<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="14.5"/>` +
    `<cols>${cols}</cols><sheetData>${rows.join('')}</sheetData>` +
    (merges.length ? `<mergeCells count="${merges.length}">${merges.join('')}</mergeCells>` : '') +
    `</worksheet>`
  );
}

const font = (extra: string, color = '') => `<font>${extra}<sz val="11"/>${color}<name val="Aptos Narrow"/><family val="2"/></font>`;
const fill = (rgb: string) =>
  `<fill><patternFill patternType="solid"><fgColor rgb="FF${rgb}"/><bgColor indexed="64"/></patternFill></fill>`;
const side = (name: string) => `<${name} style="thin"><color indexed="64"/></${name}>`;
const xf = (fontId: number, fillId: number, align: 'left' | 'center', numFmtId = 0) =>
  `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">` +
  `<alignment horizontal="${align}" vertical="center"${align === 'left' ? ' indent="1"' : ''}/></xf>`;

const STYLES_XML =
  `${XML}<styleSheet xmlns="${MAIN_NS}">` +
  `<numFmts count="1"><numFmt numFmtId="164" formatCode="0&quot;%&quot;"/></numFmts>` +
  `<fonts count="3">${font('')}${font('<b/>', '<color rgb="FFFFFFFF"/>')}${font('<b/>')}</fonts>` +
  `<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fill('00B0F0')}${fill('D1D1D1')}</fills>` +
  `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>` +
  `<border>${side('left')}${side('right')}${side('top')}${side('bottom')}<diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  // The order here is what STYLE refers to.
  `<cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `${xf(1, 2, 'left')}${xf(1, 2, 'center')}${xf(2, 3, 'center')}${xf(0, 0, 'left')}${xf(0, 0, 'center')}${xf(0, 0, 'center', 164)}</cellXfs>` +
  `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

const CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
export const XLSX_MIME = `${CONTENT_TYPE}.sheet`;

const STATIC_PARTS = {
  '[Content_Types].xml':
    `${XML}<Types xmlns="${PACKAGE_NS}/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="${CONTENT_TYPE}.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${CONTENT_TYPE}.worksheet+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="${CONTENT_TYPE}.styles+xml"/></Types>`,
  '_rels/.rels': `${XML}<Relationships xmlns="${PACKAGE_NS}/relationships"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  'xl/workbook.xml': `${XML}<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels':
    `${XML}<Relationships xmlns="${PACKAGE_NS}/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="${REL_NS}/styles" Target="styles.xml"/></Relationships>`,
  'xl/styles.xml': STYLES_XML,
};

export function toXlsx(items: ItemView[]): Buffer {
  const parts = { ...STATIC_PARTS, 'xl/worksheets/sheet1.xml': sheetXml(items) };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)]))));
}
