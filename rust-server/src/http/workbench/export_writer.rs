use std::{
    fs::File,
    io::{self, Write},
};
use zip::{write::SimpleFileOptions, ZipWriter};

/// First row of each worksheet is reserved for the column names.
pub(super) const SHEET_ROWS: usize = 1_048_576 - 1;
const SHEET_COLUMNS: usize = 16_384;
const CELL_LENGTH: usize = 32_767;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Format {
    Xlsx,
    Csv,
    Json,
}

/// A batch can be encoded without owning the file or waiting for earlier batches.
pub(super) fn encode(
    format: Format,
    first_row: usize,
    rows: Vec<Vec<Option<String>>>,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    if format == Format::Xlsx && rows.len() > SHEET_ROWS - first_row % SHEET_ROWS {
        return Err("导出批次跨越了 Excel 工作表边界".into());
    }
    for (i, row) in rows.into_iter().enumerate() {
        let cells = row.iter().map(|v| v.as_deref());
        match format {
            Format::Csv => csv_row(&mut bytes, cells),
            Format::Json => {
                if first_row != 0 || i != 0 {
                    bytes.push(b',');
                }
                serde_json::to_writer(&mut bytes, &row).map_err(|e| e.to_string())?;
            }
            Format::Xlsx => xlsx_row(&mut bytes, first_row % SHEET_ROWS + i + 2, cells)?,
        }
    }
    Ok(bytes)
}

fn csv_row<'a>(out: &mut Vec<u8>, cells: impl Iterator<Item = Option<&'a str>>) {
    for (i, cell) in cells.enumerate() {
        if i != 0 {
            out.push(b',');
        }
        let Some(text) = cell else { continue };
        // CSV quoting alone doesn't prevent a spreadsheet from evaluating formulas.
        let trimmed = text
            .trim_start_matches(|c: char| c.is_whitespace() || c.is_control() || c == '\u{feff}');
        let protect = text.starts_with(['\t', '\r', '\n'])
            || trimmed.starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠']);
        let quote = text.contains([',', '"', '\r', '\n']);
        if quote {
            out.push(b'"');
        }
        if protect {
            out.push(b'\'');
        }
        for part in text.split_inclusive('"') {
            out.extend_from_slice(part.as_bytes());
            if part.ends_with('"') {
                out.push(b'"');
            }
        }
        if quote {
            out.push(b'"');
        }
    }
    out.extend_from_slice(b"\r\n");
}

fn xlsx_row<'a>(
    out: &mut Vec<u8>,
    number: usize,
    cells: impl Iterator<Item = Option<&'a str>>,
) -> Result<(), String> {
    write!(out, r#"<row r="{number}">"#).unwrap();
    for (i, cell) in cells.enumerate() {
        if i >= SHEET_COLUMNS {
            return Err("Excel 最多支持 16384 列，请改用 CSV 或 JSON 导出".into());
        }
        // Always emit a cell, even for NULL, so later columns stay in position.
        let Some(text) = cell else {
            out.extend_from_slice(b"<c/>");
            continue;
        };
        if text.len() > CELL_LENGTH
            && text.encode_utf16().take(CELL_LENGTH + 1).count() > CELL_LENGTH
        {
            return Err(format!("工作表第 {number} 行第 {} 列超过 Excel 单元格 32767 字符限制，请改用 CSV 或 JSON 导出", i + 1));
        }
        out.extend_from_slice(br#"<c t="inlineStr"><is><t xml:space="preserve">"#);
        xlsx_text(out, text);
        out.extend_from_slice(b"</t></is></c>");
    }
    out.extend_from_slice(b"</row>");
    Ok(())
}

fn xlsx_text(out: &mut Vec<u8>, text: &str) {
    let mut start = 0;
    for (i, ch) in text.char_indices() {
        let escape = match ch {
            '&' => "&amp;",
            '<' => "&lt;",
            '>' => "&gt;",
            '\r' => "&#13;",
            // Escape a literal OOXML escape sequence before Excel can interpret it.
            '_' if text.as_bytes().get(i + 1..i + 7).is_some_and(|s| {
                s[0] == b'x' && s[5] == b'_' && s[1..5].iter().all(u8::is_ascii_hexdigit)
            }) =>
            {
                "_x005F_"
            }
            '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => {
                out.extend_from_slice(&text.as_bytes()[start..i]);
                write!(out, "_x{:04X}_", ch as u32).unwrap();
                start = i + ch.len_utf8();
                continue;
            }
            _ => continue,
        };
        out.extend_from_slice(&text.as_bytes()[start..i]);
        out.extend_from_slice(escape.as_bytes());
        start = i + ch.len_utf8();
    }
    out.extend_from_slice(&text.as_bytes()[start..]);
}

pub(super) struct Writer(Output);

enum Output {
    Csv(File),
    Json(File),
    Xlsx(Box<Workbook>),
}

impl Writer {
    pub(super) fn new(
        mut file: File,
        format: Format,
        columns: Vec<String>,
    ) -> Result<Self, String> {
        let names = columns.iter().map(|s| Some(s.as_str()));
        Ok(Self(match format {
            Format::Csv => {
                let mut header = b"\xef\xbb\xbf".to_vec();
                csv_row(&mut header, names);
                file.write_all(&header).map_err(io_error)?;
                Output::Csv(file)
            }
            Format::Json => {
                let mut header = br#"{"columns":"#.to_vec();
                serde_json::to_writer(&mut header, &columns).map_err(|e| e.to_string())?;
                header.extend_from_slice(br#","rows":["#);
                file.write_all(&header).map_err(io_error)?;
                Output::Json(file)
            }
            Format::Xlsx => {
                let mut header = Vec::new();
                xlsx_row(&mut header, 1, names)?;
                let mut workbook = Box::new(Workbook {
                    zip: ZipWriter::new(file),
                    header,
                    sheets: 0,
                    rows: 0,
                });
                workbook.start_sheet().map_err(io_error)?;
                Output::Xlsx(workbook)
            }
        }))
    }

    pub(super) fn append(&mut self, bytes: &[u8], row_count: usize) -> Result<(), String> {
        match &mut self.0 {
            Output::Csv(file) | Output::Json(file) => file.write_all(bytes),
            Output::Xlsx(book) => book.append(bytes, row_count),
        }
        .map_err(io_error)
    }

    pub(super) fn finish(self) -> Result<File, String> {
        match self.0 {
            Output::Csv(file) => Ok(file),
            Output::Json(mut file) => {
                file.write_all(b"]}").map_err(io_error)?;
                Ok(file)
            }
            Output::Xlsx(book) => book.finish().map_err(io_error),
        }
    }
}

fn io_error(e: io::Error) -> String {
    format!("写入导出文件失败：{e}")
}

struct Workbook {
    zip: ZipWriter<File>,
    header: Vec<u8>,
    sheets: usize,
    rows: usize,
}

const REL_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MAIN_NS: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_ROOT: &[u8] =
    br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#;
const SHEET_END: &[u8] = b"</sheetData></worksheet>";

impl Workbook {
    fn start_sheet(&mut self) -> io::Result<()> {
        self.sheets += 1;
        self.rows = 0;
        self.zip.start_file(
            format!("xl/worksheets/sheet{}.xml", self.sheets),
            SimpleFileOptions::default()
                .compression_level(Some(1))
                .large_file(true),
        )?;
        write!(self.zip, r#"<worksheet xmlns="{MAIN_NS}"><sheetData>"#)?;
        self.zip.write_all(&self.header)
    }

    fn append(&mut self, bytes: &[u8], row_count: usize) -> io::Result<()> {
        if self.rows == SHEET_ROWS && row_count != 0 {
            self.zip.write_all(SHEET_END)?;
            self.start_sheet()?;
        }
        if row_count > SHEET_ROWS - self.rows {
            return Err(io::Error::other("导出批次跨越了 Excel 工作表边界"));
        }
        self.zip.write_all(bytes)?;
        self.rows += row_count;
        Ok(())
    }

    // Only the final sheet count is needed to generate the package index.
    fn finish(mut self) -> io::Result<File> {
        let zip = &mut self.zip;
        zip.write_all(SHEET_END)?;
        let options = SimpleFileOptions::default();
        zip.start_file("_rels/.rels", options)?;
        zip.write_all(REL_ROOT)?;
        write!(
            zip,
            r#"<Relationship Id="rId1" Type="{REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>"#
        )?;

        zip.start_file("xl/workbook.xml", options)?;
        write!(
            zip,
            r#"<workbook xmlns="{MAIN_NS}" xmlns:r="{REL_NS}"><sheets>"#
        )?;
        for n in 1..=self.sheets {
            write!(
                zip,
                r#"<sheet name="Sheet{n}" sheetId="{n}" r:id="rId{n}"/>"#
            )?;
        }
        zip.write_all(b"</sheets></workbook>")?;

        zip.start_file("xl/_rels/workbook.xml.rels", options)?;
        zip.write_all(REL_ROOT)?;
        for n in 1..=self.sheets {
            write!(
                zip,
                r#"<Relationship Id="rId{n}" Type="{REL_NS}/worksheet" Target="worksheets/sheet{n}.xml"/>"#
            )?;
        }
        zip.write_all(b"</Relationships>")?;

        zip.start_file("[Content_Types].xml", options)?;
        zip.write_all(br#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>"#)?;
        for n in 1..=self.sheets {
            write!(
                zip,
                r#"<Override PartName="/xl/worksheets/sheet{n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>"#
            )?;
        }
        zip.write_all(b"</Types>")?;
        Ok(self.zip.finish()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Seek};
    use tempfile::tempfile;

    fn writer(format: Format, columns: &[&str]) -> Writer {
        Writer::new(
            tempfile().unwrap(),
            format,
            columns.iter().map(|s| s.to_string()).collect(),
        )
        .unwrap()
    }

    fn read_text(writer: Writer) -> String {
        let mut file = writer.finish().unwrap();
        file.rewind().unwrap();
        io::read_to_string(file).unwrap()
    }

    #[test]
    fn json_keeps_duplicate_columns_null_and_order_across_batches() {
        let mut writer = writer(Format::Json, &["列", "列"]);
        let first = encode(
            Format::Json,
            0,
            vec![
                vec![None, Some("".into())],
                vec![Some("a\n\"b".into()), None],
            ],
        )
        .unwrap();
        let last = encode(Format::Json, 2, vec![vec![Some("0001".into()), None]]).unwrap();
        writer.append(&first, 2).unwrap();
        writer.append(&last, 1).unwrap();
        let result: serde_json::Value = serde_json::from_str(&read_text(writer)).unwrap();
        assert_eq!(
            result,
            serde_json::json!({
                "columns":["列", "列"],
                "rows":[[null,""],["a\n\"b",null],["0001",null]]
            })
        );
    }

    #[test]
    fn csv_quotes_multiline_fields_and_protects_headers_and_values() {
        let mut writer = writer(Format::Csv, &["=1", "姓名", "a,b"]);
        let rows = encode(
            Format::Csv,
            0,
            vec![
                vec![Some(" \t@cmd".into()), Some("中\r\n\"文\"".into()), None],
                vec![Some("+x".into()), Some("-x".into()), Some("=X(1,2)".into())],
            ],
        )
        .unwrap();
        writer.append(&rows, 2).unwrap();
        assert_eq!(
            read_text(writer),
            concat!(
                "\u{feff}'=1,姓名,\"a,b\"\r\n",
                "' \t@cmd,\"中\r\n\"\"文\"\"\",\r\n",
                "'+x,'-x,\"'=X(1,2)\"\r\n"
            )
        );
    }

    fn xml(zip: &mut zip::ZipArchive<File>, name: &str) -> String {
        let mut text = String::new();
        zip.by_name(name)
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        roxmltree::Document::parse(&text).unwrap();
        text
    }

    #[test]
    fn empty_exports_keep_headers() {
        assert_eq!(read_text(writer(Format::Csv, &["id"])), "\u{feff}id\r\n");
        assert_eq!(
            read_text(writer(Format::Json, &["id"])),
            r#"{"columns":["id"],"rows":[]}"#
        );
        let file = writer(Format::Xlsx, &["id"]).finish().unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let sheet = xml(&mut zip, "xl/worksheets/sheet1.xml");
        assert!(sheet.contains(">id</t>"));
        assert_eq!(sheet.matches("<row ").count(), 1);
    }

    #[test]
    fn xlsx_starts_a_new_sheet_with_headers_and_preserves_text() {
        let mut writer = writer(Format::Xlsx, &["id", "可空", "a&b"]);
        // Jump to the last row without constructing a million rows in this test.
        let Output::Xlsx(book) = &mut writer.0 else {
            unreachable!()
        };
        book.rows = SHEET_ROWS - 1;
        let last = encode(
            Format::Xlsx,
            SHEET_ROWS - 1,
            vec![vec![
                Some("01234567890123456789".into()),
                None,
                Some(" =<&>\r\0_x0001_😀 ".into()),
            ]],
        )
        .unwrap();
        writer.append(&last, 1).unwrap();
        let next = encode(
            Format::Xlsx,
            SHEET_ROWS,
            vec![vec![Some("=1+2".into()), None, None]],
        )
        .unwrap();
        writer.append(&next, 1).unwrap();
        let mut zip = zip::ZipArchive::new(writer.finish().unwrap()).unwrap();
        xml(&mut zip, "_rels/.rels");
        assert!(xml(&mut zip, "xl/workbook.xml").contains(r#"sheetId="2""#));
        assert!(xml(&mut zip, "xl/_rels/workbook.xml.rels").contains("worksheets/sheet2.xml"));
        assert!(xml(&mut zip, "[Content_Types].xml").contains("/xl/worksheets/sheet2.xml"));
        let a = xml(&mut zip, "xl/worksheets/sheet1.xml");
        let b = xml(&mut zip, "xl/worksheets/sheet2.xml");
        for sheet in [&a, &b] {
            assert!(sheet.contains(r#"<row r="1">"#));
            assert!(sheet.contains(">a&amp;b</t>"));
            assert!(!sheet.contains("<f>"));
        }
        assert!(a.contains(r#"<row r="1048576">"#));
        assert!(a.contains(">01234567890123456789</t></is></c><c/>"));
        assert!(a.contains("> =&lt;&amp;&gt;&#13;_x0000__x005F_x0001_😀 </t>"));
        assert!(b.contains(r#"<row r="2"><c t="inlineStr">"#));
        assert!(b.contains(">=1+2</t>"));
    }

    #[test]
    fn xlsx_rejects_overflow_instead_of_silently_truncating() {
        assert!(encode(Format::Xlsx, SHEET_ROWS - 1, vec![vec![], vec![]]).is_err());
        assert!(encode(Format::Xlsx, 0, vec![vec![None; SHEET_COLUMNS + 1]]).is_err());
        assert!(encode(Format::Xlsx, 0, vec![vec![Some("字".repeat(CELL_LENGTH))]]).is_ok());
        assert!(encode(
            Format::Xlsx,
            0,
            vec![vec![Some("字".repeat(CELL_LENGTH + 1))]]
        )
        .is_err());
    }
}
