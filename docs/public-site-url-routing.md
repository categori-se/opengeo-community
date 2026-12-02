# Public section URLs

The public library presents Data, Techniques, Projects and Guides under `/data/`,
`/techniques/`, `/projects/` and `/guides/`. Source projects, Publication identities,
saved revisions, resource permissions and compiled asset ownership remain unchanged.
The Studio and Demo application routes are separate from this presentation policy.

`scripts/public-site-routes.mjs` owns the section mapping and generates the public
viewer function from a finite inventory of published HTML paths. Downloadable HTML
inside asset directories is excluded. Flat articles use extensionless URLs;
publication and directory indexes retain trailing slashes. Foundations and Guide
pages share a physical publication while keeping distinct visible sections.

The function redirects only known document variants and rewrites canonical requests
to their existing compiled files. Explicit asset aliases preserve relative imports
and styles across the added section depth. Longest prefixes win. Marine has an
actual Projects mount; its old root path was a redirect stub and cannot supply its
compiled assets. The pages host redirects only Marine's document addresses. Other
publications and immutable edition routes continue through their existing behavior.

The shared site shell carries the same document mapping for navigation, search,
canonical metadata and article links. Relative article links resolve against the
original physical page before mapping to their visible section. This is necessary
for nested publications; changing only sidebar links leaves body links ambiguous.
Notebook snapshots embed their shared presentation and must be refreshed explicitly.

Generate an alias-only candidate first:

```sh
node scripts/public-site-routes.mjs published-pages.json public-aliases.js --aliases-only
node scripts/test-public-site-routes.mjs
```

Review the generated function and enforce CloudFront's 10 KiB code limit. The
handler uses ES5 syntax and precomputed path arrays because CloudFront's syntax
and regex execution limits differ from Node. A local VM test does not replace
CloudFront development tests. Preserve failed test receipts and change the cause
before retrying. Validate document routing, relative assets and query strings.

Publish missing target mounts and the shared shell while aliases keep old addresses
working. Enable legacy redirects only after the canonical pages render. Use fresh
distribution ETags, preserve unrelated associations and origin configuration, and
test the actual public pages after cutover. This policy never authorizes changing
resource access or private application routes.

The existing guarded operator workflow owns distribution associations and native
Studio preview/review/publication owns content cutovers. The origin-prefix publisher
must retain the viewer association when updating its release prefix. Roll back by
removing only the added association with a fresh ETag; the old physical release and
legacy paths remain available. Keep exact deployment receipts outside public source.

Publication continuation also needs a bounded database response. Migration `0198`
returns the previous release plan on the initial claim, where it validates retained
objects. Once the current plan is sealed, that earlier plan is redundant and the
resumed claim returns it as null. This prevents the two plans plus build/source
proof exceeding the Data API response limit after acquiring a lease. The migration
preserves function ownership, grants, security settings and all authorization and
lease logic. Its focused PostgreSQL regression is
`node --test database/test/framework-publication-resume-payload.test.mjs`.
This is a guarded correction for the installed native claim layout. Apply it as
an exact selected migration against a pinned existing ledger. Other function
layouts fail closed and need their own compatibility review; the regression
does not establish every historical or fresh-schema upgrade combination.
