// Extracts plain text from uploaded Word, PowerPoint, and Excel (OOXML zip) files.
import { strFromU8, unzipSync } from "fflate";

/** Text kept per file. */
export const MAX_FILE_CHARS = 200_000;
/** Spreadsheet columns read per row. */
const MAX_COLUMNS = 100;

export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, code: string) => {
		const lower = code.toLowerCase();
		try {
			if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16));
			if (lower.startsWith("#")) return String.fromCodePoint(Number(lower.slice(1)));
		} catch {
			return match;
		}
		return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " } as Record<string, string>)[lower] ?? match;
	});
}

function tidy(text: string): string {
	return text
		.replace(/^﻿/, "")
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t ]+/g, " ")
		.replace(/ ?\n ?/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim()
		.slice(0, MAX_FILE_CHARS);
}

/** Office files are zip archives of XML. */
function unzip(bytes: Uint8Array, wanted: (name: string) => boolean): Record<string, string> {
	const files = unzipSync(bytes, { filter: (file) => wanted(file.name) });
	return Object.fromEntries(Object.entries(files).map(([name, data]) => [name, strFromU8(data)]));
}

function attr(tag: string, name: string): string {
	return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
}

function xmlText(xml: string): string {
	return decodeEntities(xml.replace(/<[^>]+>/g, ""));
}

function wordText(bytes: Uint8Array): string {
	const xml = unzip(bytes, (name) => name === "word/document.xml")["word/document.xml"] ?? "";
	return tidy(
		xmlText(
			xml
				.replace(/<w:tab\/>/g, "\t")
				.replace(/<w:br\/>|<\/w:p>|<\/w:tr>/g, "\n")
				.replace(/<\/w:tc>/g, " | "),
		),
	);
}

function slidesText(bytes: Uint8Array): string {
	const files = unzip(bytes, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
	const number = (name: string) => Number(/(\d+)\.xml$/.exec(name)?.[1]);
	const slides = Object.keys(files).sort((a, b) => number(a) - number(b));
	return tidy(slides.map((name) => `Slide ${number(name)}:\n${xmlText(files[name].replace(/<\/a:p>|<a:br\/>/g, "\n"))}`).join("\n\n"));
}

function columnIndex(ref: string): number {
	let index = 0;
	for (const letter of /^[A-Z]+/.exec(ref)?.[0] ?? "") index = index * 26 + letter.charCodeAt(0) - 64;
	return index - 1;
}

/** Spreadsheets store dates as day counts since 1899-12-30, styled as dates. */
function dateStyles(styles: string): Set<number> {
	const custom = new Map([...styles.matchAll(/<(?:\w+:)?numFmt\b[^>]*>/g)].map((m) => [Number(attr(m[0], "numFmtId")), attr(m[0], "formatCode")]));
	const isDateFormat = (id: number) => {
		if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return true;
		const code = decodeEntities(custom.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
		return /[dmyhs]/i.test(code) && !/^general$/i.test(code);
	};
	const xfs = /<(?:\w+:)?cellXfs\b[^>]*>(.*?)<\/(?:\w+:)?cellXfs>/s.exec(styles)?.[1] ?? "";
	const dates = new Set<number>();
	[...xfs.matchAll(/<(?:\w+:)?xf\b[^>]*>/g)].forEach((m, index) => {
		if (isDateFormat(Number(attr(m[0], "numFmtId")))) dates.add(index);
	});
	return dates;
}

function fromSerialDate(serial: number): string {
	const date = new Date(Math.round((serial - 25569) * 86_400_000));
	if (Number.isNaN(date.getTime())) return String(serial);
	const iso = date.toISOString();
	return serial % 1 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function sheetsText(bytes: Uint8Array): string {
	const files = unzip(bytes, (name) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(name));
	// Some writers prefix every tag with a namespace, like <x:row>.
	const runs = (xml: string) => [...xml.matchAll(/<(?:\w+:)?t\b[^>]*>(.*?)<\/(?:\w+:)?t>/gs)].map((t) => decodeEntities(t[1])).join("");
	const shared = [...(files["xl/sharedStrings.xml"] ?? "").matchAll(/<(?:\w+:)?si\b[^>]*>(.*?)<\/(?:\w+:)?si>/gs)].map((m) => runs(m[1]));
	const dates = dateStyles(files["xl/styles.xml"] ?? "");
	const targets = new Map(
		[...(files["xl/_rels/workbook.xml.rels"] ?? "").matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)].map((m) => [attr(m[0], "Id"), attr(m[0], "Target")]),
	);
	const sheets = [...(files["xl/workbook.xml"] ?? "").matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)].map((m) => {
		const target = (targets.get(attr(m[0], "\\w+:id")) ?? "").replace(/^\/?(xl\/)?/, "");
		return { name: decodeEntities(attr(m[0], "name")), xml: files[`xl/${target}`] ?? "" };
	});

	const out: string[] = [];
	for (const sheet of sheets) {
		const lines: string[] = [];
		for (const row of sheet.xml.matchAll(/<(?:\w+:)?row\b[^>]*>(.*?)<\/(?:\w+:)?row>/gs)) {
			const cells: string[] = [];
			for (const cell of row[1].matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>(.*?)<\/(?:\w+:)?c>)/gs)) {
				const tag = cell[1];
				const inner = cell[2] ?? "";
				const ref = attr(tag, "r");
				const column = ref ? columnIndex(ref) : cells.length;
				if (column >= MAX_COLUMNS) continue;
				const type = attr(tag, "t");
				const raw = /<(?:\w+:)?v>(.*?)<\/(?:\w+:)?v>/s.exec(inner)?.[1];
				let value: string;
				if (type === "s") value = shared[Number(raw)] ?? "";
				else if (type === "inlineStr") value = runs(inner);
				else if (raw !== undefined && !type && dates.has(Number(attr(tag, "s") || 0))) value = fromSerialDate(Number(raw));
				else value = decodeEntities(raw ?? "");
				cells[column] = value.replace(/\s+/g, " ").trim();
			}
			const line = Array.from(cells, (value) => value ?? "").join(" | ");
			if (line.replace(/[\s|]/g, "")) lines.push(line.replace(/( \| )+$/, ""));
		}
		if (lines.length) out.push(`Sheet "${sheet.name}":\n${lines.join("\n")}`);
	}
	return tidy(out.join("\n\n"));
}

/** Text of a Word, PowerPoint or Excel file; null for anything else. */
export function officeText(name: string, bytes: Uint8Array): string | null {
	if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return null;
	if (/\.(docx|docm|dotx)$/i.test(name)) return wordText(bytes);
	if (/\.(pptx|pptm|potx)$/i.test(name)) return slidesText(bytes);
	if (/\.(xlsx|xlsm|xltx)$/i.test(name)) return sheetsText(bytes);
	return null;
}
