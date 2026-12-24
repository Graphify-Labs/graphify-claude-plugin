import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractLookups, isTestPath } from "../../plugins/graphify/hooks/lib/identifiers.mjs";

const symbols = (prompt) => extractLookups(prompt).symbols;

describe("identifiers the prompt names", () => {
  test("backticked names, dotted, snake_case, camelCase, PascalCase and CONSTANT_CASE", () => {
    assert.deepEqual(
      symbols("Who calls `Store` and http.Handler, handle_request, getUserById, HostedIndexWorker and MAX_RETRIES?"),
      ["Store", "http.Handler", "handle_request", "getUserById", "HostedIndexWorker", "MAX_RETRIES"],
    );
  });

  test("backticked names come first, then names in prose order, then code blocks", () => {
    assert.deepEqual(
      symbols("Does parse_config reach `Loader`?\n```\nvalidate_input(x)\n```"),
      ["Loader", "parse_config", "validate_input"],
    );
  });

  test("call parens and method dots are dropped; qualified forms are kept", () => {
    assert.deepEqual(symbols("`.run()` and `Field.clean()` and `Cls#method` and std::io::Read"), [
      "run",
      "Field.clean",
      "Cls#method",
      "std::io::Read",
    ]);
  });

  test("plain words, product names, domains and abbreviations are not identifiers", () => {
    assert.deepEqual(
      symbols("Explain the Store in plain words. JavaScript, GitHub, TypeScript, graphify.com, e.g, i.e and U.S are not code."),
      [],
    );
  });

  test("a backticked snippet with spaces is not a name", () => {
    assert.deepEqual(symbols("What does `if err != nil { return }` do?"), []);
  });

  test("duplicates are sent once", () => {
    assert.deepEqual(symbols("`Store` Store `Store` store_get store_get"), ["Store", "store_get"]);
  });
});

describe("cleaning (recommendation 3b)", () => {
  test("example text is dropped", () => {
    assert.deepEqual(
      symbols("Rename Field.clean everywhere, for example `forms.Field.clean`. Also update handle_request."),
      ["Field.clean", "handle_request"],
    );
    assert.deepEqual(symbols("List the implementers (e.g. MemStore or SqlStore) of `Store`."), ["Store"]);
    assert.deepEqual(symbols("Interfaces such as io.Reader matter less. parse_body matters more."), ["parse_body"]);
    assert.deepEqual(symbols("For instance, legacy_handler is old. new_handler is current."), ["new_handler"]);
  });

  test("test files and test names are dropped", () => {
    const out = extractLookups(
      "Fix handle_request; see store_test.go, tests/test_api.py, src/app.test.ts, TestHandleRequest, test_handle and HandlerTests.",
    );
    assert.deepEqual(out.symbols, ["handle_request"]);
    assert.deepEqual(out.files, []);
  });

  test("file paths are kept for narrowing, with line suffixes removed", () => {
    const out = extractLookups("Where is `Store` used in pkg/api/handler.go:42 and ./internal/db/conn.go#L10 and main.py?");
    assert.deepEqual(out.files, ["pkg/api/handler.go", "internal/db/conn.go", "main.py"]);
  });

  test("package paths narrow lookups", () => {
    const out = extractLookups("Which types implement `Migration` in pkg/services/sqlstore/migrator? And pkg/store.Store?");
    assert.deepEqual(out.symbols, ["Migration", "store.Store"]);
    assert.deepEqual(out.directories, ["pkg/services/sqlstore/migrator", "pkg"]);
  });

  test("path-qualified symbols are sent as written", () => {
    assert.deepEqual(symbols("Explain `billing/refund.py::refund`"), ["billing/refund.py::refund"]);
  });

  test("absolute and parent paths, URLs and e-mail addresses are never sent", () => {
    const out = extractLookups(
      "Compare /etc/passwd.conf, ../secret/keys.py, ~/notes.md, https://example.com/a/b_c.py and dev@example.com with load_keys.",
    );
    assert.deepEqual(out.files, []);
    assert.deepEqual(out.symbols, ["load_keys"]);
  });

  test("credentials are never sent", () => {
    const out = extractLookups(
      "Is `ghp_abcdefghijklmnopqrstuvwxyz0123456789` or AKIAABCDEFGHIJKLMNOP or `gfy_mcp_abc123def456` or " +
        "`xoxb_1234567890_abcdef` or `sk_live_abc123` or `d41d8cd98f00b204e9800998ecf8427e` leaked by rotate_keys?",
    );
    assert.deepEqual(out.symbols, ["rotate_keys"]);
  });

  test("only the start of a very long prompt is read", () => {
    const prompt = `${"word ".repeat(2000)} late_identifier`;
    assert.deepEqual(symbols(prompt), []);
  });

  test("anything that is not a string gives nothing", () => {
    for (const value of [undefined, null, 42, {}, ""]) {
      assert.deepEqual(extractLookups(value), { symbols: [], files: [], directories: [] });
    }
  });
});

test("isTestPath", () => {
  for (const p of ["tests/a.py", "pkg/x_test.go", "src/a.spec.ts", "a/__tests__/b.js", "test_x.py", "src/FooTest.java"]) {
    assert.ok(isTestPath(p), p);
  }
  for (const p of ["src/testing_utils.go", "pkg/store.go", "contest/a.py"]) {
    assert.ok(!isTestPath(p), p);
  }
});
