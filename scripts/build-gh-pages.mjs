// Builds _site/ — the GitHub Pages copy of the storefront, with no OpenKBS
// involvement at all.
//
// GitHub Pages serves a project site under a sub-path
// (https://<user>.github.io/<repo>/), while every page in site/ links with
// root-absolute URLs (/styles.css, /category/electronics). This script copies
// site/ to _site/ and rewrites those URLs to the sub-path, then adds the two
// shims a static host needs:
//
//   /<base>/api?go=<id>   -> the catalog Lambda (?go= counts the click)
//   /<base>/api?tg=<src>  -> the catalog Lambda (?tg= Telegram invite)
//   /<base>/d/<id>        -> the catalog Lambda (?share=<id>, link preview)
//
// and mirrors each category page as category/<slug>/index.html, because Pages
// answers /<base>/category/<slug> from the .html file but 404s the same URL
// with a trailing slash, where it goes looking for a directory index.
//
// It also stamps the home page footer with when the catalog pages were last
// refreshed from the API, read from the .build/catalog.json that
// scripts/build-pages.mjs leaves behind, so the Pages copy says how fresh it is.
// Without that file (a push-only deploy) the stamp says the pages came from the
// repo and no live refresh happened.
//
// On OpenKBS nothing changes: `openkbs site deploy` still uploads site/.
//
//   node scripts/build-gh-pages.mjs
import { cp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_DIR = join(ROOT, 'site');
const OUT_DIR = join(ROOT, '_site');
const CATALOG_RUN = join(ROOT, '.build', 'catalog.json');
const API = 'https://ghzfcfbdwidurfqkjaateras4m0hnndz.lambda-url.eu-central-1.on.aws/';

// "owner/repo" -> /repo ; an <owner>.github.io repository is served at the root
const repo = (process.env.GITHUB_REPOSITORY || '').split('/')[1] || 'alidealer';
const BASE = repo.endsWith('.github.io') ? '' : `/${repo}`;

// A quoted string that starts with a single slash and continues with a path
// character. Deliberately skips "/" on its own (used by split('/')),
// "//host" protocol-relative URLs and the "/>" of an inline SVG self-closing tag.
const QUOTED_PATH = /(["'`])\/(?=[A-Za-z0-9_.?\-])/g;
// href="/" / src="/" — the bare root link, which QUOTED_PATH deliberately skips.
const BARE_ROOT = /\b(href|src|action)=(["'])\/\2/g;

const rewriteHtml = (src) =>
    src
        .replace(QUOTED_PATH, `$1${BASE}/`)
        .replace(BARE_ROOT, (m, attr, q) => `${attr}=${q}${BASE}/${q}`);

const rewriteJs = (src) => src.replace(QUOTED_PATH, `$1${BASE}/`);
// The service worker precaches the site shell; its bare '/' entry is skipped by
// QUOTED_PATH (which leaves split('/') alone), so point it at the sub-path.
const rewriteServiceWorker = (src) => rewriteJs(src).replace("['/',", `['${BASE}/',`);
const rewriteJson = (src) => src.replace(QUOTED_PATH, `$1${BASE}/`).replace(/"\/"/g, `"${BASE}/"`);

async function walk(dir, base = dir) {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...await walk(full, base));
        else out.push(relative(base, full));
    }
    return out;
}

const pageShim = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="robots" content="noindex">
    <title>Redirecting…</title>
    <script>
        // /api?go=<id>, /api?tg=<source> — the catalog Lambda owns these routes.
        location.replace(${JSON.stringify(API)} + (location.search || ''));
    </script>
</head>
<body>
    <p><a href="${API}">Continue</a></p>
</body>
</html>
`;

const notFoundShim = `<script>
    (function () {
        var base = ${JSON.stringify(BASE)};
        var api = ${JSON.stringify(API)};
        var path = location.pathname;
        var rest = base && path.indexOf(base + '/') === 0 ? path.slice(base.length) : path;

        // /d/<id> and /d/he/<id> — the deal's link-preview route on the Lambda.
        var share = rest.match(/^\\/d\\/(.+)$/);
        if (share) return location.replace(api + '?share=' + encodeURIComponent(share[1]));

        // Any other path that lost the sub-path (old bookmark, external link).
        if (base && path !== base && path.indexOf(base + '/') !== 0) {
            return location.replace(base + path + location.search + location.hash);
        }

        // GitHub Pages may not map an extensionless URL to its .html file.
        if (/^\\/[^.]*$/.test(rest) && !/\\/$/.test(rest)) {
            return location.replace(path + '.html' + location.search + location.hash);
        }
    })();
</script>
`;

await mkdir(OUT_DIR, { recursive: true });
await cp(SITE_DIR, OUT_DIR, { recursive: true });

const files = await walk(OUT_DIR);
let rewritten = 0;

for (const rel of files) {
    const ext = extname(rel).toLowerCase();
    const file = join(OUT_DIR, rel);

    if (ext === '.html' || ext === '.htm') {
        await writeFile(file, rewriteHtml(await readFile(file, 'utf8')));
        rewritten++;
    } else if (ext === '.js') {
        const src = await readFile(file, 'utf8');
        await writeFile(file, rel === 'sw.js' ? rewriteServiceWorker(src) : rewriteJs(src));
        rewritten++;
    } else if (rel === 'manifest.json') {
        await writeFile(file, rewriteJson(await readFile(file, 'utf8')));
        rewritten++;
    }
}

// Trailing-slash category URLs: /<base>/category/<slug>/ needs a directory
// index, which the .html files alone don't provide. Written after the rewrite
// pass so the mirror carries the sub-path links too.
const categoryPages = files.filter(rel => /^(he\/)?category\/[^/]+\.html$/.test(rel));
for (const rel of categoryPages) {
    const dir = rel.replace(/\.html$/, '');
    await mkdir(join(OUT_DIR, dir), { recursive: true });
    await writeFile(join(OUT_DIR, dir, 'index.html'), await readFile(join(OUT_DIR, rel), 'utf8'));
}

// The build stamp: when the catalog pages were last rebuilt from the live API.
const formatUtc = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${hh}:${mm} UTC`;
};

let catalog = null;
try {
    catalog = JSON.parse(await readFile(CATALOG_RUN, 'utf8'));
} catch {
    catalog = null;
}

const builtAt = formatUtc(new Date().toISOString());
const catalogAt = catalog && formatUtc(catalog.refreshedAt);
const stampText = catalogAt
    ? `Catalog refreshed from the API on ${catalogAt}`
      + (catalog.deals ? ` · ${catalog.deals} deals` : '')
      + (catalog.guides ? `, ${catalog.guides} guides` : '')
      + ` · Pages build ${builtAt}`
    : `Catalog pages come from the repo, not a live API refresh (Pages build ${builtAt})`;
const stamp = `        <p id="build-stamp" style="margin:14px 0 0;font-size:11px;line-height:1.6;opacity:.65">${stampText}</p>`;

// /api is a directory so that Pages answers /api?go=… with 200 (and keeps the
// query string) before the redirect runs.
await mkdir(join(OUT_DIR, 'api'), { recursive: true });
await writeFile(join(OUT_DIR, 'api', 'index.html'), pageShim);

// 404.html: keep the branded page, add the /d/ and .html-fallback shims.
const notFoundPath = join(OUT_DIR, '404.html');
const notFound = await readFile(notFoundPath, 'utf8');
await writeFile(
    notFoundPath,
    notFound.includes('</head>') ? notFound.replace('</head>', `${notFoundShim}</head>`) : notFoundShim + notFound,
);

// Home page: the visible stamp in the footer, plus a meta tag so the freshness
// can be checked with a single curl.
const homePath = join(OUT_DIR, 'index.html');
const home = await readFile(homePath, 'utf8');
const meta = `<meta name="catalog-refreshed" content="${catalog && catalog.refreshedAt ? catalog.refreshedAt : ''}">`;
await writeFile(
    homePath,
    home
        .replace(/\n\s*<\/head>/, `\n    ${meta}\n    </head>`)
        .replace(/\n\s*<\/footer>/, `\n${stamp}\n        </footer>`),
);

// No Jekyll: serve the files exactly as built.
await writeFile(join(OUT_DIR, '.nojekyll'), '');

console.log(`Built _site (base "${BASE || '/'}"): ${files.length} files copied, ${rewritten} rewritten, ${categoryPages.length} category pages mirrored for trailing-slash URLs.`);
console.log(`Catalog stamp: ${catalogAt || 'no live refresh in this build'}`);
