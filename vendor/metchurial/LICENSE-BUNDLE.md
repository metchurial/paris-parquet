# metchurial-js Bundle License

> **Draft for the owner's review.** Written to implement the decision "keep the
> source private, license the distributed bundle" (option (b) in #21). It has not
> been reviewed by a lawyer; have it checked before the first public release.

Copyright (c) 2026 CynicDog.

**The Bundle** means the built files that metchurial-js publishes under `dist/`
(for example `metchurial.js`, `metchurial-db2.js`, `metchurial-spark.js` and
`metchurial-client.js`), exactly as published.

Permission is hereby granted, free of charge, to any person obtaining a copy of
the Bundle, to use, copy, embed and redistribute the Bundle, including inlining
it into a web page, a document or an application and distributing that page,
document or application publicly or commercially, subject to these conditions:

1. **Notices travel with it.** This licence notice and the third-party notices
   in the Bundle's header, and `THIRD_PARTY_NOTICES.txt` (or its text), must be
   kept with every copy. Where the Bundle is inlined into a single file, the
   header comment stays in place and the notices text is included in that file.
2. **Packaging is allowed, changing it is not.** You may concatenate, inline,
   encode (for example base64) or compress the Bundle, and serve it from any
   location. You may not represent a modified Bundle as the original.
3. **The source is not licensed.** This licence covers the Bundle only. It grants
   no right to the source code from which the Bundle is built, and no right to
   reverse engineer the Bundle for the purpose of publishing a derived source.
4. **Third-party components** inside the Bundle (the ANTLR runtime, the grammars
   and the parsers generated from them, and data derived from metchurial) are
   licensed under their own terms, reproduced in `THIRD_PARTY_NOTICES.txt`. This
   licence does not change them.

THE BUNDLE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHOR BE LIABLE
FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT
OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE BUNDLE OR ITS USE.

## Short form (in every artifact's header)

> metchurial-js Bundle License: you may use, copy, embed and redistribute this
> file, including inlined in a web page, provided this notice and the
> third-party notices are kept; packaging (concatenation, inlining, encoding,
> compression) is allowed, modification is not; the source is not licensed;
> provided "as is", without warranty. Full text: LICENSE-BUNDLE.md.
