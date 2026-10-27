import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "../src/lib/markdown.ts";
import { html } from "../src/lib/html.ts";
import { base32Encode, hashPassword, totp, verifyPassword, verifyTotp } from "../src/lib/security.ts";
import { evaluateText, normalize, regexProblem, type KeywordRule } from "../src/domain/moderation.ts";
import { safeNext } from "../src/lib/http.ts";
import { csvCell } from "../src/lib/format.ts";

const rule = (p: Partial<KeywordRule>): KeywordRule => ({ id: p.label ?? "r", label: "r", pattern: "", match_type: "exact", severity: "medium", action: "block", active: 1, hits: 0, ...p });

test("templates escape interpolated values", () => {
  assert.equal(String(html`<p>${"<script>alert(1)</script>"}</p>`), "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
});

test("markdown never passes raw HTML or unsafe links", () => {
  const out = renderMarkdown('<img src=x onerror=alert(1)>\n\n[click](javascript:alert(1))\n\n**bold** [ok](https://kuhu.example)');
  assert.ok(!out.includes("<img src=x"));
  assert.ok(!out.includes("javascript:"));
  assert.ok(out.includes("<strong>bold</strong>"));
  assert.ok(out.includes('href="https://kuhu.example"'));
});

test("passwords hash with scrypt and verify", () => {
  const h = hashPassword("correct horse battery");
  assert.ok(h.startsWith("scrypt$"));
  assert.ok(verifyPassword("correct horse battery", h));
  assert.ok(!verifyPassword("wrong", h));
});

test("TOTP matches RFC 6238 test vector and tolerates one step of drift", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(totp(secret, 59_000), "287082");
  assert.ok(verifyTotp(secret, totp(secret, 1_000_000), 1_000_000 + 30_000));
  assert.ok(!verifyTotp(secret, "000000", 1_000_000));
});

test("keyword engine: exact, normalized, phrase, regex, allowlist", () => {
  const rules = [
    rule({ label: "spam", pattern: "free followers", match_type: "phrase", action: "block" }),
    rule({ label: "insult", pattern: "idiot", match_type: "normalized", action: "mask" }),
    rule({ label: "phone", pattern: "\\d{10}", match_type: "regex", action: "warn" }),
    rule({ label: "place", pattern: "Scunthorpe", action: "allow" }),
    rule({ label: "word", pattern: "cunt", match_type: "normalized", action: "block" }),
  ];
  assert.equal(evaluateText("Get FREE   followers", rules).action, "block");
  const masked = evaluateText("you 1d1ooot", rules);
  assert.equal(masked.action, "mask");
  assert.ok(!masked.masked.includes("1d1ooot"));
  assert.equal(evaluateText("call 9876543210", rules).action, "warn");
  assert.equal(evaluateText("I live in Scunthorpe", rules).action, "allow");
  assert.equal(evaluateText("hello friend", rules).action, "allow");
  assert.equal(normalize("Ïdíøt"), "idiøt".replace("ø", "ø"));
});

test("unsafe regex rules are refused", () => {
  assert.ok(regexProblem("(a+)+$"));
  assert.ok(regexProblem("(x)\\1"));
  assert.equal(regexProblem("bit\\.ly/\\S+"), null);
});

test("redirect targets stay on-site", () => {
  assert.equal(safeNext("//evil.com"), "/home");
  assert.equal(safeNext("https://evil.com"), "/home");
  assert.equal(safeNext("/\\evil.com"), "/home");
  assert.equal(safeNext("/checkout/plus?interval=year"), "/checkout/plus?interval=year");
});

test("CSV export neutralises spreadsheet formulas", () => {
  assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
});
