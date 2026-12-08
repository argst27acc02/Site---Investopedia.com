import fs from "node:fs/promises";
import path from "node:path";

// ==========================================
// IMPORTANT CONFIGURATIONS (EDIT HERE)
// ==========================================

let startUrls = [
  "http://teenporn24.net/",
  // "https://example.com/",
];

let allowedCrawlDomains = [
  "teenporn24.net",
  // "example.com",
];


let extraSitemapUrls = [
  // "https://example.com/sitemap_index.xml",
];

let autoDiscoverRootSitemap = true;
let outputDir = "./output";
let logFilePath = "./output/crawler.log";
let saveExtensionlessAsIndex = true; // true: /investing-4427685 -> /investing-4427685/index.html | false: -> /investing-4427685.html
let concurrencyLimit = 10;
let requestTimeoutMs = 15000;

let requestHeaders = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Upgrade-Insecure-Requests": "1",
};
// ==========================================

let allowedDomainSet = new Set(
  allowedCrawlDomains.map(function (domain) {
    return domain.toLowerCase();
  })
);
let crawlQueue = [];
let seenUrls = new Set();
let stats = {
  sitemapsDownloaded: 0,
  sitemapsFailed: 0,
  htmlDownloaded: 0,
  htmlSaved: 0,
  nonHtmlSkipped: 0,
  redirectBlocked: 0,
  urlsRegistered: 0,
  duplicatesSkipped: 0,
  domainSkipped: 0,
  attrsAbsolutized: 0,
  anchorLinksRelativized: 0,
  errors: 0,
};
let logWriteChain = Promise.resolve();

function writeLog(level, message) {
  let timestamp = new Date().toISOString();
  let line = `[${timestamp}] [${level}] ${message}`;
  console.log(line);

  logWriteChain = logWriteChain
    .then(async function () {
      await fs.mkdir(path.dirname(logFilePath), { recursive: true });
      await fs.appendFile(logFilePath, `${line}\n`, "utf8");
    })
    .catch(function (err) {
      console.error(`Failed writing log file: ${err.message}`);
    });

  return logWriteChain;
}

function toPosixPath(filePath) {
  return filePath.split(path.sep).join("/");
}

function escapeAttrValue(val) {
  return String(val).replace(/"/g, "&quot;");
}

function normalizeUrl(rawUrl, baseUrl) {
  try {
    let parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function isNonWebScheme(rawValue) {
  let trimmed = rawValue.trim().toLowerCase();
  return (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:")
  );
}

function toAbsoluteUrl(rawAttrValue, baseUrl) {
  if (isNonWebScheme(rawAttrValue)) {
    return rawAttrValue;
  }

  try {
    let resolved = new URL(rawAttrValue.trim(), baseUrl);
    return resolved.toString();
  } catch {
    return rawAttrValue;
  }
}

function extractBaseHref(htmlText, pageUrl) {
  let baseMatch =
    /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/i.exec(
      htmlText
    );
  if (!baseMatch) {
    return pageUrl;
  }

  let rawBase = (baseMatch[1] || baseMatch[2] || baseMatch[3] || "").trim();
  if (!rawBase) {
    return pageUrl;
  }

  try {
    return new URL(rawBase, pageUrl).toString();
  } catch {
    return pageUrl;
  }
}

function isDomainAllowed(urlString) {
  try {
    let parsed = new URL(urlString);
    return allowedDomainSet.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function buildHtmlPath(urlString) {
  let parsed = new URL(urlString);
  let domain = parsed.hostname.toLowerCase();
  let pathname = decodeURIComponent(parsed.pathname);

  if (pathname === "/" || pathname === "") {
    pathname = "/index.html";
  } else if (pathname.endsWith("/")) {
    pathname = `${pathname}index.html`;
  } else if (/\.html?$/i.test(pathname)) {
    // Keep explicit .htm / .html path
  } else if (saveExtensionlessAsIndex) {
    // e.g. /investing-4427685 -> /investing-4427685/index.html
    pathname = `${pathname}/index.html`;
  } else {
    pathname = `${pathname}.html`;
  }

  let segments = pathname
    .split("/")
    .filter(Boolean)
    .map(function (part) {
      return part.replace(/[<>:"|?*]/g, "_");
    });

  return path.join(outputDir, domain, ...segments);
}

function buildLocalRelativeHref(currentHtmlFile, targetUrlWithHash, effectiveBase) {
  if (isNonWebScheme(targetUrlWithHash)) {
    return null;
  }

  try {
    let resolvedTarget = new URL(targetUrlWithHash.trim(), effectiveBase);
    if (
      resolvedTarget.protocol !== "http:" &&
      resolvedTarget.protocol !== "https:"
    ) {
      return null;
    }

    if (!allowedDomainSet.has(resolvedTarget.hostname.toLowerCase())) {
      return null;
    }

    let targetHtmlFile = buildHtmlPath(resolvedTarget.toString());
    let fromDirPosix = path.posix.dirname(toPosixPath(currentHtmlFile));
    let toFilePosix = toPosixPath(targetHtmlFile);

    let relPath = path.posix.relative(fromDirPosix, toFilePosix);
    if (!relPath || relPath === "") {
      relPath = "index.html";
    }

    // Keep fragment hash if present
    return `${relPath}${resolvedTarget.hash || ""}`;
  } catch {
    return null;
  }
}

function rewriteHtmlAttributes(htmlText, pageUrl, currentHtmlFile) {
  let effectiveBase = extractBaseHref(htmlText, pageUrl);
  let absConvertedCount = 0;
  let relAnchorCount = 0;

  let rewritten = htmlText.replace(
    /(<([a-zA-Z0-9:-]+)\b)([^>]*?)(\b(?:href|src)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))([^>]*>)/gi,
    function (
      fullMatch,
      tagOpenStart,
      tagName,
      beforeAttr,
      attrEq,
      doubleVal,
      singleVal,
      unquotedVal,
      afterAttr
    ) {
      let attrNameMatch = /\b(href|src)\s*=\s*$/i.exec(attrEq);
      let attrName = attrNameMatch ? attrNameMatch[1].toLowerCase() : "href";
      let origAttrName = attrNameMatch ? attrNameMatch[1] : "href";

      let rawValue = "";
      if (doubleVal !== undefined) {
        rawValue = doubleVal;
      } else if (singleVal !== undefined) {
        rawValue = singleVal;
      } else {
        rawValue = unquotedVal || "";
      }

      let absValue = toAbsoluteUrl(rawValue, effectiveBase);
      if (absValue !== rawValue) {
        absConvertedCount += 1;
      }

      let finalValue = absValue;
      let isAnchorHref =
        tagName.toLowerCase() === "a" && attrName === "href";

      if (isAnchorHref) {
        let localRel = buildLocalRelativeHref(
          currentHtmlFile,
          absValue,
          effectiveBase
        );
        if (localRel) {
          finalValue = localRel;
          relAnchorCount += 1;
        }
      }

      let origDataAttrName = `data-original-${attrName}`;
      let hasDataOrigAttr = new RegExp(
        `\\bdata-original-${attrName}\\s*=`,
        "i"
      ).test(`${beforeAttr} ${afterAttr}`);

      let dataOrigSnippet = hasDataOrigAttr
        ? ""
        : ` ${origDataAttrName}="${escapeAttrValue(rawValue)}"`;

      return `${tagOpenStart}${beforeAttr}${origAttrName}="${escapeAttrValue(finalValue)}"${dataOrigSnippet}${afterAttr}`;
    }
  );

  return {
    html: rewritten,
    absConvertedCount: absConvertedCount,
    relAnchorCount: relAnchorCount,
  };
}

function buildSitemapPath(urlString) {
  let parsed = new URL(urlString);
  let domain = parsed.hostname.toLowerCase();
  let pathname = decodeURIComponent(parsed.pathname);

  if (pathname.endsWith("/")) {
    pathname = `${pathname}sitemap.xml`;
  }

  let segments = pathname
    .split("/")
    .filter(Boolean)
    .map(function (part) {
      return part.replace(/[<>:"|?*]/g, "_");
    });

  return path.join(outputDir, domain, "sitemaps", ...segments);
}

async function fetchResource(urlString) {
  let startedAt = Date.now();
  let controller = new AbortController();
  let timer = setTimeout(function () {
    controller.abort();
  }, requestTimeoutMs);

  try {
    let response = await fetch(urlString, {
      signal: controller.signal,
      redirect: "follow",
      headers: requestHeaders,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    let contentType = response.headers.get("content-type") || "";
    let body = await response.text();
    let elapsedMs = Date.now() - startedAt;

    return {
      body: body,
      contentType: contentType,
      finalUrl: response.url,
      status: response.status,
      elapsedMs: elapsedMs,
      bytes: Buffer.byteLength(body, "utf8"),
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractXmlLocs(xmlText) {
  let regex = /<loc[^>]*>([\s\S]*?)<\/loc>/gi;
  let locs = [];
  let match = regex.exec(xmlText);

  while (match !== null) {
    let value = match[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();

    if (value) {
      locs.push(value);
    }
    match = regex.exec(xmlText);
  }

  return locs;
}

async function downloadSitemapTree(
  sitemapUrl,
  visitedSitemaps,
  collectedUrls,
  depth
) {
  if (!visitedSitemaps) {
    visitedSitemaps = new Set();
  }
  if (!collectedUrls) {
    collectedUrls = new Set();
  }
  if (!depth) {
    depth = 0;
  }

  let normalized = normalizeUrl(sitemapUrl);
  if (!normalized || visitedSitemaps.has(normalized)) {
    return collectedUrls;
  }
  visitedSitemaps.add(normalized);

  try {
    let fetched = await fetchResource(normalized);
    let sitemapFile = buildSitemapPath(normalized);
    await fs.mkdir(path.dirname(sitemapFile), { recursive: true });
    await fs.writeFile(sitemapFile, fetched.body, "utf8");
    stats.sitemapsDownloaded += 1;

    let locs = extractXmlLocs(fetched.body);
    let isIndex = /<sitemapindex[\s>]/i.test(fetched.body);

    await writeLog(
      "SITEMAP_DOWNLOADED",
      `depth=${depth} status=${fetched.status} bytes=${fetched.bytes} time=${fetched.elapsedMs}ms type=${isIndex ? "index" : "urlset"} locs=${locs.length} url="${normalized}" saved="${sitemapFile}"`
    );

    let acceptedCount = 0;
    for (let loc of locs) {
      let resolved = normalizeUrl(loc, normalized);
      if (!resolved) continue;

      if (!isDomainAllowed(resolved)) {
        stats.domainSkipped += 1;
        await writeLog(
          "DOMAIN_SKIPPED",
          `source="sitemap" sitemap="${normalized}" skippedUrl="${resolved}"`
        );
        continue;
      }

      if (isIndex) {
        await writeLog(
          "SUB_SITEMAP_FOUND",
          `parent="${normalized}" child="${resolved}"`
        );
        await downloadSitemapTree(
          resolved,
          visitedSitemaps,
          collectedUrls,
          depth + 1
        );
      } else {
        collectedUrls.add(resolved);
        acceptedCount += 1;
      }
    }

    if (!isIndex) {
      await writeLog(
        "SITEMAP_PARSED",
        `url="${normalized}" allowedPageLocs=${acceptedCount} totalUniquePageLocsSoFar=${collectedUrls.size}`
      );
    }
  } catch (error) {
    stats.sitemapsFailed += 1;
    stats.errors += 1;
    await writeLog(
      "SITEMAP_ERROR",
      `depth=${depth} url="${normalized}" error="${error.message}"`
    );
  }

  return collectedUrls;
}

function extractLinksFromHtml(htmlText, pageUrl) {
  let effectiveBase = extractBaseHref(htmlText, pageUrl);
  let found = new Set();
  let hrefRegex =
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/gi;
  let match = hrefRegex.exec(htmlText);

  while (match !== null) {
    let rawHref = (match[1] || match[2] || match[3] || "").trim();
    if (!isNonWebScheme(rawHref)) {
      let resolved = normalizeUrl(rawHref, effectiveBase);
      if (resolved) {
        found.add(resolved);
      }
    }
    match = hrefRegex.exec(htmlText);
  }

  return Array.from(found);
}

async function enqueueUrl(rawUrl, source, parentUrl) {
  let normalized = normalizeUrl(rawUrl);
  if (!normalized) return false;

  if (!isDomainAllowed(normalized)) {
    stats.domainSkipped += 1;
    await writeLog(
      "DOMAIN_SKIPPED",
      `source="${source}" parent="${parentUrl || "N/A"}" url="${normalized}"`
    );
    return false;
  }

  if (seenUrls.has(normalized)) {
    stats.duplicatesSkipped += 1;
    return false;
  }

  seenUrls.add(normalized);
  crawlQueue.push(normalized);
  stats.urlsRegistered += 1;

  // 1-based position currently inside crawlQueue
  let queueIndex1Based = crawlQueue.length;

  await writeLog(
    "URL_REGISTERED",
    `queueIndex=${queueIndex1Based} queueLength=${crawlQueue.length} totalRegistered=${stats.urlsRegistered} source="${source}" parent="${parentUrl || "N/A"}" url="${normalized}"`
  );

  return true;
}

async function seedInitialUrls() {
  await writeLog(
    "SEED_START",
    `startUrlsCount=${startUrls.length} allowedDomains=${JSON.stringify(allowedCrawlDomains)} concurrency=${concurrencyLimit} saveExtensionlessAsIndex=${saveExtensionlessAsIndex} autoDiscoverRootSitemap=${autoDiscoverRootSitemap}`
  );

  for (let url of startUrls) {
    await enqueueUrl(url, "start_url", null);
  }

  let sitemapsToCheck = new Set(extraSitemapUrls);
  if (autoDiscoverRootSitemap) {
    for (let url of startUrls) {
      let normalized = normalizeUrl(url);
      if (normalized && isDomainAllowed(normalized)) {
        let parsed = new URL(normalized);
        sitemapsToCheck.add(`${parsed.origin}/sitemap.xml`);
      }
    }
  }

  await writeLog(
    "SITEMAP_PHASE_START",
    `initialSitemaps=${JSON.stringify(Array.from(sitemapsToCheck))}`
  );

  let sitemapPageUrls = new Set();
  for (let sitemapUrl of sitemapsToCheck) {
    await downloadSitemapTree(sitemapUrl, new Set(), sitemapPageUrls, 0);
  }

  let appendedToStartUrls = 0;
  for (let pageUrl of sitemapPageUrls) {
    if (!startUrls.includes(pageUrl)) {
      startUrls.push(pageUrl);
      appendedToStartUrls += 1;
    }
    await enqueueUrl(pageUrl, "sitemap", null);
  }

  await writeLog(
    "SITEMAP_PHASE_DONE",
    `sitemapPageUrlsFound=${sitemapPageUrls.size} appendedToStartUrls=${appendedToStartUrls} startUrlsTotal=${startUrls.length} queuedNow=${crawlQueue.length}`
  );
}

async function runWorker(workerId) {
  while (crawlQueue.length > 0) {
    let currentUrl = crawlQueue.shift();
    if (!currentUrl) break;

    await writeLog(
      "DEQUEUE",
      `worker=${workerId} remainingQueue=${crawlQueue.length} url="${currentUrl}"`
    );

    try {
      let fetched = await fetchResource(currentUrl);
      stats.htmlDownloaded += 1;

      let redirected = fetched.finalUrl !== currentUrl;
      await writeLog(
        "URL_DOWNLOADED",
        `worker=${workerId} status=${fetched.status} bytes=${fetched.bytes} time=${fetched.elapsedMs}ms contentType="${fetched.contentType}" redirected=${redirected} url="${currentUrl}" finalUrl="${fetched.finalUrl}"`
      );

      if (!isDomainAllowed(fetched.finalUrl)) {
        stats.redirectBlocked += 1;
        await writeLog(
          "REDIRECT_BLOCKED",
          `worker=${workerId} from="${currentUrl}" to="${fetched.finalUrl}"`
        );
        continue;
      }

      let isHtml =
        fetched.contentType.includes("text/html") ||
        fetched.contentType.includes("application/xhtml+xml") ||
        /^\s*<!doctype html|<html/i.test(fetched.body);

      if (!isHtml) {
        stats.nonHtmlSkipped += 1;
        await writeLog(
          "NON_HTML_SKIPPED",
          `worker=${workerId} contentType="${fetched.contentType}" url="${fetched.finalUrl}"`
        );
        continue;
      }

      let links = extractLinksFromHtml(fetched.body, fetched.finalUrl);
      let htmlFile = buildHtmlPath(fetched.finalUrl);
      let rewriteResult = rewriteHtmlAttributes(
        fetched.body,
        fetched.finalUrl,
        htmlFile
      );

      await fs.mkdir(path.dirname(htmlFile), { recursive: true });
      await fs.writeFile(htmlFile, rewriteResult.html, "utf8");
      stats.htmlSaved += 1;
      stats.attrsAbsolutized += rewriteResult.absConvertedCount;
      stats.anchorLinksRelativized += rewriteResult.relAnchorCount;

      await writeLog(
        "HTML_SAVED",
        `worker=${workerId} absConverted=${rewriteResult.absConvertedCount} relAnchors=${rewriteResult.relAnchorCount} linksFound=${links.length} url="${fetched.finalUrl}" saved="${htmlFile}"`
      );

      let newlyAddedCount = 0;
      for (let link of links) {
        let added = await enqueueUrl(link, "html_link", fetched.finalUrl);
        if (added) {
          newlyAddedCount += 1;
        }
      }

      await writeLog(
        "LINKS_PROCESSED",
        `worker=${workerId} parent="${fetched.finalUrl}" totalLinks=${links.length} newlyRegistered=${newlyAddedCount} currentQueue=${crawlQueue.length}`
      );
    } catch (error) {
      stats.errors += 1;
      await writeLog(
        "DOWNLOAD_ERROR",
        `worker=${workerId} url="${currentUrl}" error="${error.message}"`
      );
    }
  }

  await writeLog("WORKER_EXIT", `worker=${workerId} queueEmpty=true`);
}

async function startCrawler() {
  let runStartTime = Date.now();
  await fs.mkdir(path.dirname(logFilePath), { recursive: true });
  await fs.writeFile(logFilePath, "", "utf8");

  await seedInitialUrls();

  let workers = [];
  for (let i = 1; i <= concurrencyLimit; i += 1) {
    workers.push(runWorker(i));
  }

  await Promise.all(workers);

  let durationSec = ((Date.now() - runStartTime) / 1000).toFixed(2);
  await writeLog(
    "CRAWL_SUMMARY",
    `durationSec=${durationSec}s sitemapsDownloaded=${stats.sitemapsDownloaded} sitemapsFailed=${stats.sitemapsFailed} htmlDownloaded=${stats.htmlDownloaded} htmlSaved=${stats.htmlSaved} attrsAbsolutized=${stats.attrsAbsolutized} relAnchors=${stats.anchorLinksRelativized} urlsRegistered=${stats.urlsRegistered} duplicatesSkipped=${stats.duplicatesSkipped} domainSkipped=${stats.domainSkipped} nonHtmlSkipped=${stats.nonHtmlSkipped} redirectBlocked=${stats.redirectBlocked} errors=${stats.errors} totalSeen=${seenUrls.size}`
  );
}

startCrawler().catch(async function (error) {
  stats.errors += 1;
  await writeLog(
    "FATAL_ERROR",
    `message="${error.message}" stack="${error.stack}"`
  );
  process.exitCode = 1;
});