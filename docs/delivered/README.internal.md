# docs/delivered — mirror of the client repo's `docs/`

Exact copy of `BraveLabs/docs/` as delivered (synced 2026-10-20). The client repo was
started before this one, so docs 01–15 (Weeks 1–5) and 19 (reports, written 2026-09-20
straight into the client repo) never existed here. `docs/` one level up is this repo's own,
newer set (07–12 cover the same ground as the client's 16, 18, 20, 21 with more detail).

Rule from now on: a frontend doc is written here first, then copied to the client repo and
to this folder in the same migration. Re-sync check:
`diff -rq BraveLabs/docs longeny-internal/docs/delivered -x README.internal.md`.
