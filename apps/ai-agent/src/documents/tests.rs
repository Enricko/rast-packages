use super::read::{self, Section, Trouble};
use super::*;
use std::io::Write;

fn office(files: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, content) in files {
        zip.start_file(*name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// A PDF with a page for each text.
fn pdf(pages: &[&str]) -> Vec<u8> {
    let kids: Vec<String> = (0..pages.len())
        .map(|n| format!("{} 0 R", 4 + n * 2))
        .collect();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            pages.len()
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".into(),
    ];
    for (n, text) in pages.iter().enumerate() {
        let show = format!("BT /F1 12 Tf 72 700 Td ({text}) Tj ET");
        objects.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {} 0 R /Resources << /Font << /F1 3 0 R >> >> >>", 5 + n * 2));
        objects.push(format!(
            "<< /Length {} >>\nstream\n{show}\nendstream",
            show.len()
        ));
    }
    let mut out = String::from("%PDF-1.4\n");
    let mut places = Vec::new();
    for (n, object) in objects.iter().enumerate() {
        places.push(out.len());
        out.push_str(&format!("{} 0 obj\n{object}\nendobj\n", n + 1));
    }
    let start = out.len();
    out.push_str(&format!(
        "xref\n0 {}\n0000000000 65535 f \n",
        objects.len() + 1
    ));
    for place in places {
        out.push_str(&format!("{place:010} 00000 n \n"));
    }
    out.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF",
        objects.len() + 1
    ));
    out.into_bytes()
}

fn texts(extension: &str, bytes: &[u8]) -> Vec<(String, String)> {
    read::text_of(extension, bytes)
        .unwrap()
        .into_iter()
        .map(|s| (s.place, s.text))
        .collect()
}

fn pair(place: &str, text: &str) -> (String, String) {
    (place.into(), text.into())
}

#[test]
fn documents_of_each_kind_give_their_text_and_places() {
    let found = texts(
        "pdf",
        &pdf(&[
            "Delivery takes five days.",
            "The refund period is thirty days.",
        ]),
    );
    assert_eq!(
        found,
        [
            pair("page 1", "Delivery takes five days."),
            pair("page 2", "The refund period is thirty days."),
        ]
        .map(|(p, t)| (p, t))
        .to_vec()
    );

    let word = office(&[
        (
            "word/document.xml",
            r#"<?xml version="1.0"?><w:document><w:body>
<w:p><w:r><w:t>Before &amp; above</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Refunds</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Within </w:t></w:r><w:r><w:t>30&#160;days</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>
<mc:AlternateContent><mc:Choice><w:p><w:r><w:t>Box</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>Box</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Month</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Parcels</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>"#,
        ),
        (
            "word/footnotes.xml",
            r#"<w:footnotes><w:footnote><w:p><w:r><w:t>A note</w:t></w:r></w:p></w:footnote></w:footnotes>"#,
        ),
    ]);
    assert_eq!(
        texts("docx", &word),
        vec![
            pair(PARAGRAPHS, "Before & above"),
            pair(
                "\"Refunds\"",
                "Refunds\nWithin 30\u{a0}days\nBox\nMonth  | Parcels"
            ),
            pair("notes", "A note"),
        ]
    );

    let excel = office(&[
        (
            "xl/workbook.xml",
            r#"<workbook><sheets><sheet name="Sales &amp; more" sheetId="1" r:id="rId7"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            r#"<Relationships><Relationship Id="rId7" Target="worksheets/sheet3.xml"/></Relationships>"#,
        ),
        (
            "xl/sharedStrings.xml",
            r#"<sst><si><t>Month</t></si><si><r><t>Octo</t></r><r><t>ber</t></r><rPh><t>no</t></rPh></si></sst>"#,
        ),
        (
            "xl/worksheets/sheet3.xml",
            r#"<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>Parcels</t></is></c></row><row><c t="s"><v>1</v></c><c><f>A1</f><v>4812</v></c><c s="1"/></row></sheetData></worksheet>"#,
        ),
    ]);
    assert_eq!(
        texts("xlsx", &excel),
        vec![pair(
            "sheet \"Sales & more\"",
            "Month | Parcels\nOctober | 4812"
        )]
    );

    let slide = |text: &str| format!("<p:sld><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:sld>");
    let (first, tenth) = (slide("Welcome"), slide("The end"));
    let slides = office(&[
        ("ppt/slides/slide10.xml", &tenth),
        ("ppt/slides/slide2.xml", &first),
    ]);
    assert_eq!(
        texts("pptx", &slides),
        vec![pair("slide 2", "Welcome"), pair("slide 10", "The end")]
    );

    let text = office(&[(
        "content.xml",
        r#"<office:text><text:p>Hello<text:s/>there</text:p><text:h text:outline-level="1">Terms</text:h><text:p>Pay <text:span>now</text:span></text:p></office:text>"#,
    )]);
    assert_eq!(
        texts("odt", &text),
        vec![
            pair(PARAGRAPHS, "Hello there"),
            pair("\"Terms\"", "Terms\nPay now")
        ]
    );
    let sheet = office(&[(
        "content.xml",
        r#"<office:spreadsheet><table:table table:name="One"><table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell/><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>"#,
    )]);
    assert_eq!(
        texts("ods", &sheet),
        vec![pair("sheet \"One\"", "a |  | b")]
    );
}

#[tokio::test]
async fn pages_and_odd_files_are_read_or_say_why() {
    let page = b"<html><head><title>T</title><style>p{}</style><script>if (a<b) {'</p>'}</script></head><body><h1>Hi</h1><p>One <b>two</b>\n three &lt;4</p>a < b</body>";
    let found = read::read("html", page.to_vec()).await.unwrap();
    assert!(
        found[0].text.contains("Hi\n") && found[0].text.contains("One two three <4"),
        "{found:?}"
    );
    assert!(
        !found[0].text.contains("p{}") && !found[0].text.contains("if (a"),
        "{found:?}"
    );
    // Latin-1, and something that is no text.
    assert_eq!(
        read::read("txt", b"caf\xe9".to_vec()).await.unwrap()[0].text,
        "café"
    );
    assert!(matches!(
        read::read("txt", vec![0, 1, 2]).await,
        Err(Trouble::Document(_))
    ));
    assert!(read::text_of("docx", b"not a zip").is_err());
    assert!(read::text_of("pdf", b"%PDF-1.4 broken").is_err());
    // Broken markup ends.
    for broken in [
        "<",
        "<a",
        "<a b=\"",
        "</",
        "<!--",
        "<![CDATA[",
        "&#xZZ;&",
        "<w:t>x",
    ] {
        let _ = read::html_text(broken);
    }
}

#[test]
fn passages_keep_lines_whole_and_say_where_they_are() {
    let section = |place: &str, text: String, table| Section {
        place: place.into(),
        text,
        table,
    };
    assert!(passages(&[section(LINES, " \n\n".into(), false)]).is_empty());
    let text: String = (1..=100)
        .map(|n| format!("This is line number {n} of it\n"))
        .collect();
    let found = passages(&[section(LINES, text.clone(), false)]);
    assert!(found.len() > 2);
    assert_eq!(found[0].0, "line 1");
    assert!(found
        .iter()
        .all(|(_, text)| text.chars().count() <= PASSAGE));
    // Every line is somewhere, and a passage starts with the last one's end.
    for n in 1..=100 {
        assert!(
            found.iter().any(|(_, t)| t
                .lines()
                .any(|l| l == format!("This is line number {n} of it"))),
            "{n}"
        );
    }
    assert!(
        found[0].1.ends_with(found[1].1.lines().next().unwrap())
            || found[0].1.contains(found[1].1.lines().next().unwrap())
    );
    // A table's passages all name its columns.
    let table: String = std::iter::once("Month | Parcels\n".to_string())
        .chain((1..=200).map(|n| format!("Month {n} | {}\n", n * 7)))
        .collect();
    let found = passages(&[section("sheet \"S\"", table, true)]);
    assert!(
        found.len() > 1
            && found
                .iter()
                .all(|(p, t)| p == "sheet \"S\"" && t.starts_with("Month | Parcels\n"))
    );
    // One endless line, and one without spaces.
    for long in ["word ".repeat(2000), "本".repeat(5000)] {
        let found = passages(&[section("page 1", long, false)]);
        assert!(
            found.len() >= 4 && found.iter().all(|(_, t)| t.chars().count() <= PASSAGE),
            "{}",
            found.len()
        );
    }
}

#[test]
fn searches_and_links_are_written_safely() {
    assert_eq!(
        matching("the Refund-period? \"x\" OR NEAR("),
        "\"the\" OR \"Refund\"* OR \"period\"* OR \"x\" OR \"OR\" OR \"NEAR\"*"
    );
    assert_eq!(matching("?!"), "");
    let at = |path: &str, place: &str| {
        link(&Passage {
            file: Found {
                path: path.into(),
                size: 1,
                modified_at: 1,
            },
            place: place.into(),
            content: String::new(),
        })
    };
    assert_eq!(
        at("/a b/c [1].pdf", "page 2"),
        "[c (1).pdf, page 2](</a b/c [1].pdf#page=2>)"
    );
    assert_eq!(
        at("/x/100%.txt", "line 3"),
        "[100%.txt, line 3](</x/100%25.txt>)"
    );
}

#[tokio::test]
async fn what_was_read_is_found_and_forgotten_with_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let pool = crate::db::connect_with(&dir.path().join("agent.db"), 2, &crate::app::MIGRATOR)
        .await
        .unwrap();
    let folder = folder_id(&pool, 1, "/docs").await.unwrap();
    let other = folder_id(&pool, 2, "/docs").await.unwrap();
    assert_eq!(folder_id(&pool, 1, "/docs").await.unwrap(), folder);
    let file = |path: &str| Found {
        path: path.into(),
        size: 1,
        modified_at: 1,
    };
    let part = |text: &str| vec![("page 1".to_string(), text.to_string())];
    keep(
        &pool,
        folder,
        &file("/docs/a.pdf"),
        &part("Refunds are paid within thirty days"),
        "",
    )
    .await
    .unwrap();
    keep(
        &pool,
        folder,
        &file("/docs/in/b.pdf"),
        &part("日本語のテストです, refunded"),
        "",
    )
    .await
    .unwrap();
    keep(
        &pool,
        other,
        &file("/docs/c.pdf"),
        &part("refund secrets"),
        "",
    )
    .await
    .unwrap();
    let paths = |found: Vec<Passage>| {
        let mut paths: Vec<String> = found.into_iter().map(|p| p.file.path).collect();
        paths.sort();
        paths
    };
    // Other forms of a word; one account's folder; a subfolder; part of a word.
    assert_eq!(
        paths(find(&pool, folder, "/docs", "refund").await.unwrap()),
        ["/docs/a.pdf", "/docs/in/b.pdf"]
    );
    assert_eq!(
        paths(find(&pool, folder, "/docs/in", "refund").await.unwrap()),
        ["/docs/in/b.pdf"]
    );
    assert_eq!(
        paths(find(&pool, folder, "/docs", "テスト").await.unwrap()),
        ["/docs/in/b.pdf"]
    );
    // Read again: the old text is gone from the search.
    keep(
        &pool,
        folder,
        &file("/docs/a.pdf"),
        &part("Nothing here"),
        "",
    )
    .await
    .unwrap();
    assert!(find(&pool, folder, "/docs", "thirty")
        .await
        .unwrap()
        .is_empty());
    // With the folder goes everything, the search's own words too.
    forget(&pool, 1, "/docs").await.unwrap();
    assert!(known(&pool, folder).await.unwrap().is_empty());
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_document_search WHERE ai_document_search MATCH 'nothing OR thirty'")
        .fetch_one(&pool).await.unwrap();
    assert_eq!(left, 0);
    assert_eq!(
        find(&pool, other, "/docs", "refund").await.unwrap().len(),
        1
    );
    let whole: Result<i64, _> = sqlx::query_scalar(
        "INSERT INTO ai_document_search(ai_document_search) VALUES ('integrity-check') RETURNING 1",
    )
    .fetch_one(&pool)
    .await;
    assert!(whole.is_ok() || whole.unwrap_err().to_string().contains("no rows"));
}

#[tokio::test]
async fn one_account_keeps_so_much_text_and_no_more() {
    let dir = tempfile::tempdir().unwrap();
    let pool = crate::db::connect_with(&dir.path().join("agent.db"), 2, &crate::app::MIGRATOR)
        .await
        .unwrap();
    let (one, two) = (
        folder_id(&pool, 1, "/a").await.unwrap(),
        folder_id(&pool, 1, "/b").await.unwrap(),
    );
    let other = folder_id(&pool, 2, "/a").await.unwrap();
    let file = |path: &str| Found {
        path: path.into(),
        size: 1,
        modified_at: 1,
    };
    let long = vec![("page 1".to_string(), "é".repeat(MAX_KEPT as usize - 10))];
    let short = vec![("page 1".to_string(), "eleven char".to_string())];
    keep(&pool, one, &file("/a/long.txt"), &long, "")
        .await
        .unwrap();
    // Both folders count together; another account has its own room.
    keep(&pool, two, &file("/b/short.txt"), &short, "")
        .await
        .unwrap();
    keep(&pool, other, &file("/a/short.txt"), &short, "")
        .await
        .unwrap();
    assert_eq!(known(&pool, two).await.unwrap()["/b/short.txt"].2, FULL);
    assert!(find(&pool, two, "/b", "eleven").await.unwrap().is_empty());
    assert_eq!(find(&pool, other, "/a", "eleven").await.unwrap().len(), 1);
    // The same file again takes its own room, not twice.
    keep(&pool, one, &file("/a/long.txt"), &long, "")
        .await
        .unwrap();
    assert_eq!(kept_for(&pool, two).await.unwrap(), MAX_KEPT - 10);
    forget(&pool, 1, "/a").await.unwrap();
    keep(&pool, two, &file("/b/short.txt"), &short, "")
        .await
        .unwrap();
    assert_eq!(known(&pool, two).await.unwrap()["/b/short.txt"].2, "");
}
