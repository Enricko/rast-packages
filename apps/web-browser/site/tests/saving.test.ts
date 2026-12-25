import assert from "node:assert/strict";
import { test } from "node:test";
import { attachment, fileName, isAttached, isShown } from "../src/saving";

test("pages, pictures and films are shown, the rest is saved", () => {
  for (const type of ["", "text/html", "text/plain", "image/png", "video/mp4", "application/json", "application/xhtml+xml", "application/rss+xml"]) {
    assert.ok(isShown(type), type);
  }
  for (const type of ["application/zip", "application/octet-stream", "application/pdf", "text/csv", "text/calendar", "application/vnd.ms-excel"]) {
    assert.ok(!isShown(type), type);
  }
});

test("a saved file has the name its site gave it, or that of its address", () => {
  assert.ok(isAttached(" Attachment; filename=a.txt") && isAttached("attachment"));
  assert.ok(!isAttached("inline; filename=attachment.txt") && !isAttached(null) && !isAttached("attachments"));
  assert.equal(attachment('inline; filename="a b.pdf"', "other"), 'attachment; filename="a b.pdf"');
  assert.equal(attachment("attachment; filename*=UTF-8''%e2%82%ac.txt", "other"), "attachment; filename*=UTF-8''%e2%82%ac.txt");
  assert.equal(attachment(null, "laporan (1).csv"), "attachment; filename*=UTF-8''laporan%20%281%29.csv");
  assert.equal(attachment("attachment", "é*'.txt"), "attachment; filename*=UTF-8''%C3%A9%2A%27.txt");
  assert.equal(fileName(new URL("https://example.com/a/laporan%20akhir.zip?x=1")), "laporan akhir.zip");
  assert.equal(fileName(new URL("https://example.com/")), "example.com");
  assert.equal(fileName(new URL("https://example.com/%zz")), "%zz");
  assert.equal(fileName(new URL("data:text/plain,hi")), "download");
});
