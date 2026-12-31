import { describe, expect, it } from "vitest";
import {
  AuthorFacetIndex,
  UNKNOWN_AUTHOR_LABEL,
  bookMatchesAuthorFacet,
  extractCanonicalAuthors,
} from "../apps/client/src/features/bookshelf/authorNormalize";

describe("client-v3 authorNormalize", () => {
  it("collapses nationality prefixes, role suffixes, and translator attributions", () => {
    expect(extractCanonicalAuthors("[日] 村上春树 著 / 林少华 译")).toEqual(["村上春树"]);
    expect(extractCanonicalAuthors("（日）村上春树（著）")).toEqual(["村上春树"]);
    expect(extractCanonicalAuthors("【美】F. S. 菲茨杰拉德 著；巫宁坤 译")).toEqual([
      "F.S. 菲茨杰拉德",
    ]);
    expect(extractCanonicalAuthors("加西亚·马尔克斯")).toEqual(["加西亚·马尔克斯"]);
    expect(extractCanonicalAuthors("[哥伦比亚] 加西亚 · 马尔克斯 著")).toEqual(["加西亚·马尔克斯"]);
  });

  it("never corrupts real names containing role-like characters or starting with By", () => {
    expect(extractCanonicalAuthors("张译")).toEqual(["张译"]);
    expect(extractCanonicalAuthors("李校")).toEqual(["李校"]);
    expect(extractCanonicalAuthors("王宇图")).toEqual(["王宇图"]);
    expect(extractCanonicalAuthors("张译 著")).toEqual(["张译"]);
    expect(extractCanonicalAuthors("Byron")).toEqual(["Byron"]);
    expect(extractCanonicalAuthors("by George Orwell")).toEqual(["George Orwell"]);
    expect(extractCanonicalAuthors("by: Virginia Woolf")).toEqual(["Virginia Woolf"]);
  });

  it("handles Western Last, First and spacing/case variations", () => {
    expect(extractCanonicalAuthors("Austen, Jane")).toEqual(["Jane Austen"]);
    expect(extractCanonicalAuthors("J. K. Rowling")).toEqual(["J.K. Rowling"]);
    expect(extractCanonicalAuthors("j.k. rowling")).toEqual(["j.k. rowling"]);

    const index = new AuthorFacetIndex();
    index.addBook("J. K. Rowling");
    index.addBook("J.K. Rowling");
    index.addBook("j.k. rowling");
    const opts = index.toOptions("");
    expect(opts).toHaveLength(1);
    expect(opts[0]?.count).toBe(3);
    expect(opts[0]?.label).toBe("J.K. Rowling");
  });

  it("splits multiple co-authors and unifies unknown placeholders", () => {
    expect(extractCanonicalAuthors("余华 / 苏童")).toEqual(["余华", "苏童"]);
    expect(extractCanonicalAuthors("Unknown")).toEqual([]);
    expect(extractCanonicalAuthors("佚名")).toEqual([]);
    expect(extractCanonicalAuthors("未知作者")).toEqual([]);

    const index = new AuthorFacetIndex();
    index.addBook("[日] 村上春树 著 / 林少华 译");
    index.addBook("村上春树");
    index.addBook("余华 著");
    index.addBook("Unknown");
    index.addBook("佚名");

    const opts = index.toOptions("");
    expect(opts.map((o) => [o.label, o.count])).toEqual([
      ["村上春树", 2],
      ["余华", 1],
      [UNKNOWN_AUTHOR_LABEL, 2],
    ]);
    expect(bookMatchesAuthorFacet("[日] 村上春树 / 林少华 译", opts[0]!.label)).toBe(true);
    expect(bookMatchesAuthorFacet("未知", UNKNOWN_AUTHOR_LABEL)).toBe(true);
  });
});
