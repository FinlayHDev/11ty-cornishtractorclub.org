/**
 * Shared Directus access for the Eleventy data files.
 *
 * Every loader tries Directus first and only falls back to the content that was
 * seeded from the old Strapi install (kept in ../ctc-cms/content) if the CMS is
 * unreachable. On Cloudflare Pages that fallback is fatal instead, so a CMS
 * outage fails the build and the last good deploy stays live, rather than
 * publishing a site with empty forms, gallery and officials. That happened on
 * 4 Dec 2026, when a push to main rebuilt the site while Directus was off.
 *
 * Pages sets CF_PAGES=1 on every build, so this needs no setting there. Set
 * CTC_REQUIRE_CMS=1 to get the same behaviour elsewhere, or CTC_REQUIRE_CMS=0
 * to allow the fallback on Pages (for example to publish while the CMS is down).
 *
 * REQUIRES NODE 18 OR NEWER. `fetch` is a global only from Node 18; on Node 16
 * every request throws "fetch is not defined" and the site renders with no
 * content at all. Cloudflare Pages does **not** read `engines` from package.json,
 * so the version must be pinned with a `.nvmrc` or a NODE_VERSION variable.
 */
const fs = require("fs");
const path = require("path");

/**
 * Where the bundled fallback content lives, or `null` if this checkout has none.
 *
 * In the monorepo the seeded JSON sits in `apps/ctc-cms/content`, shared with the
 * seed scripts. A standalone checkout of this repo - which is what Cloudflare
 * Pages builds - has no sibling `ctc-cms`, so a second location inside the repo
 * is checked too.
 *
 * Returning `null` rather than a path that does not exist is deliberate. A bad
 * path makes every collection resolve to `[]`, and because the monorepo *does*
 * have the files, that failure is invisible locally while producing a completely
 * empty site in production. That is exactly what happened once.
 */
const CONTENT_DIR =
  [
    path.resolve(__dirname, "../../../ctc-cms/content"), // monorepo: apps/ctc-cms/content
    path.resolve(__dirname, "../../_content"), // vendored inside this repo
  ].find((dir) => fs.existsSync(dir)) ?? null;

/**
 * Eleventy does not load .env files, so do it here. Values already present in the
 * real environment win, which is what CI (Cloudflare Pages) relies on.
 */
function loadDotEnv() {
  let text = "";
  try {
    text = fs.readFileSync(path.resolve(__dirname, "../../.env"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key]) continue;
    process.env[key] = rawValue.replace(/^["']|["']$/g, "");
  }
}

loadDotEnv();

const DIRECTUS_URL = (
  process.env.DIRECTUS_URL ||
  process.env.NEXT_PUBLIC_DIRECTUS_URL ||
  ""
).replace(/\/+$/, "");
const DIRECTUS_TOKEN = process.env.DIRECTUS_TOKEN || "";
const REQUIRE_CMS =
  process.env.CTC_REQUIRE_CMS === "1" ||
  (process.env.CF_PAGES === "1" && process.env.CTC_REQUIRE_CMS !== "0");

const warned = new Set();

function warn(scope, message) {
  if (warned.has(scope)) return;
  warned.add(scope);
  console.warn(`[ctc] ${scope}: ${message}`);
}

function configured() {
  return Boolean(DIRECTUS_URL);
}

/**
 * A `fetch` implementation, whatever Node version this is running on.
 *
 * `fetch` only became a global in Node 18. On Node 16 every request throws
 * "fetch is not defined" - and because the loaders fall back to bundled content,
 * that is easy to miss. It once shipped a site with no content at all.
 *
 * `node-fetch` is already a dependency, so use it when the global is missing.
 * That makes the build independent of the Node version, which is the point: the
 * `.nvmrc` pin can drift, but this cannot silently break.
 */
function resolveFetch() {
  if (typeof globalThis.fetch === "function") return globalThis.fetch;
  try {
    return require("node-fetch");
  } catch {
    return null;
  }
}

const fetchImpl = resolveFetch();

async function api(pathname) {
  if (!fetchImpl) {
    throw new Error(
      "no fetch implementation: this Node version has no global fetch and node-fetch is not installed",
    );
  }
  const headers = {};
  if (DIRECTUS_TOKEN) headers.Authorization = `Bearer ${DIRECTUS_TOKEN}`;
  const res = await fetchImpl(`${DIRECTUS_URL}${pathname}`, { headers });
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText} (${pathname})`);
  }
  const json = await res.json();
  return json.data;
}

/**
 * All published rows of a collection.
 *
 * `sortBy` defaults to the `sort` column that nearly every collection carries, so
 * editors control the order. Pass `null` for a collection without one: Directus
 * answers **403 Forbidden** (not 400) when asked to sort by a field the public
 * role cannot read, which looks like a permissions problem rather than a missing
 * column - exactly the sort of red herring this file exists to avoid.
 */
async function collection(name, sortBy = "sort") {
  const order = sortBy ? `&sort=${encodeURIComponent(sortBy)}` : "";
  const data = await api(
    `/items/${name}?limit=-1&filter[status][_eq]=published${order}`,
  );
  return Array.isArray(data) ? data : [];
}

/**
 * The `site_settings` singleton is read by several data files (announcement,
 * charity, siteSettings). Memoise it so the CMS is only queried once per build.
 */
let settingsPromise = null;

/** The single site_settings row. */
function settings() {
  if (!settingsPromise) {
    settingsPromise = api("/items/site_settings?limit=1").then((data) =>
      Array.isArray(data) ? (data[0] ?? {}) : (data ?? {}),
    );
    // A failed fetch must not be cached, or every later caller repeats the error.
    settingsPromise.catch(() => {
      settingsPromise = null;
    });
  }
  return settingsPromise;
}

/**
 * Bundled copy of the scraped content, used when Directus is unreachable.
 *
 * A missing file is not an error: `site_assets` has no bundled equivalent
 * because its fallback is "keep the local files". A malformed file still throws,
 * so a typo or bad edit is not swallowed.
 */
function bundled(file) {
  if (!CONTENT_DIR) {
    warn(
      "bundled",
      "this checkout has no bundled fallback content (expected a sibling ctc-cms/content or an in-repo _content), so a CMS failure will publish empty collections - set CTC_REQUIRE_CMS=1 to make that fatal instead",
    );
    return [];
  }
  const absolute = path.join(CONTENT_DIR, file);
  if (!fs.existsSync(absolute)) {
    warn(file, "no bundled fallback for this collection");
    return [];
  }
  return JSON.parse(fs.readFileSync(absolute, "utf8"));
}

/**
 * Runs `fromCms(rows)` when Directus answers, otherwise `fromBundled(bundled)`.
 * `scope` is only used for the warning message.
 */
async function load(scope, options) {
  const { collectionName, fallbackFile, fromCms, fromBundled, sortBy } = options;

  if (!configured()) {
    if (REQUIRE_CMS) {
      throw new Error(
        `DIRECTUS_URL is not set, so "${scope}" cannot be loaded: the build requires the CMS (CTC_REQUIRE_CMS=1 or a Cloudflare Pages build).`,
      );
    }
    warn(scope, "DIRECTUS_URL is not set - using bundled content");
    return fromBundled(bundled(fallbackFile));
  }

  try {
    return fromCms(await collection(collectionName, sortBy));
  } catch (error) {
    if (REQUIRE_CMS) {
      throw new Error(`Directus read failed for "${scope}": ${error.message}`);
    }
    warn(scope, `${error.message} - using bundled content`);
    return fromBundled(bundled(fallbackFile));
  }
}

/** Same as `load` but for the site_settings singleton. */
async function loadSettings(scope, fallbackFile, fromCms, fromBundled) {
  if (!configured()) {
    if (REQUIRE_CMS) {
      throw new Error(
        `DIRECTUS_URL is not set, so "${scope}" cannot be loaded: the build requires the CMS (CTC_REQUIRE_CMS=1 or a Cloudflare Pages build).`,
      );
    }
    warn(scope, "DIRECTUS_URL is not set - using bundled content");
    return fromBundled(bundled(fallbackFile));
  }

  try {
    return fromCms(await settings());
  } catch (error) {
    if (REQUIRE_CMS) {
      throw new Error(`Directus read failed for "${scope}": ${error.message}`);
    }
    warn(scope, `${error.message} - using bundled content`);
    return fromBundled(bundled(fallbackFile));
  }
}

/**
 * Turns a Directus file UUID into a URL the browser can use. Paths that are
 * already absolute (or site-relative) are passed straight through.
 */
function assetUrl(value) {
  if (!value) return "";
  if (/^(https?:)?\/\//i.test(value) || value.startsWith("/")) return value;
  if (value.startsWith("images/") || value.startsWith("files/")) return `/${value}`;
  return DIRECTUS_URL ? `${DIRECTUS_URL}/assets/${value}` : "";
}

module.exports = { load, loadSettings, assetUrl, DIRECTUS_URL };