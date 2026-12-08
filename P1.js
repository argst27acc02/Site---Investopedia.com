import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import puppeteer from "puppeteer";

const TARGET_URL = "http://teenporn24.net/";
const PORT = 3000;
const OUT_DIR = path.resolve("./captures");

await fsp.mkdir(OUT_DIR, { recursive: true });

let n = 1;
const sseClients = new Set();
const capturedNumbers = [];
let isCapturing = false;

function broadcastImage(num) {
  const payload = `data: ${JSON.stringify({ n: num, url: `/images/${num}.png` })}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

async function saveSnapshot(page, index) {
  const htmlPath = path.join(OUT_DIR, `${index}.html`);
  const pngPath = path.join(OUT_DIR, `${index}.png`);

  // Capture HTML and screenshot together
  const [html] = await Promise.all([
    page.content().catch(() => ""),
    page.screenshot({ path: pngPath, fullPage: false }).catch(() => null),
  ]);

  if (typeof html === "string") {
    await fsp.writeFile(htmlPath, html, "utf8");
  }

  // Only record & stream if the PNG was written
  if (fs.existsSync(pngPath)) {
    if (!capturedNumbers.includes(index)) {
      capturedNumbers.push(index);
    }
    broadcastImage(index);
  }
}

const VIEWER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Live Capture Stream — Investopedia SMA</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #2563eb;
      --accent-soft: #eff6ff;
      --radius: 12px;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
    }

    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: rgba(255, 255, 255, 0.9);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
      padding: 16px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }

    .title-group h1 {
      margin: 0;
      font-size: 1.125rem;
      font-weight: 650;
      letter-spacing: -0.01em;
    }

    .title-group p {
      margin: 2px 0 0;
      font-size: 0.85rem;
      color: var(--muted);
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 0.82rem;
      font-weight: 600;
    }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--accent);
      animation: pulse 1.6s infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }

    main {
      max-width: 1400px;
      margin: 24px auto;
      padding: 0 24px 48px;
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
      gap: 20px;
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
      transition: transform 0.15s ease, box-shadow 0.15s ease;
    }

    .card:hover {
      transform: translateY(-2px);
      box-shadow: 0 8px 20px rgba(15, 23, 42, 0.07);
    }

    .card-header {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 0.85rem;
      font-weight: 600;
    }

    .badge {
      font-variant-numeric: tabular-nums;
      background: #f1f5f9;
      color: #334155;
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 0.78rem;
    }

    .card img {
      display: block;
      width: 100%;
      height: 220px;
      object-fit: cover;
      background: #f1f5f9;
      cursor: zoom-in;
    }

    dialog {
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 0;
      max-width: 92vw;
      max-height: 92vh;
      background: var(--surface);
      box-shadow: 0 24px 60px rgba(15, 23, 42, 0.25);
    }

    dialog::backdrop {
      background: rgba(15, 23, 42, 0.55);
      backdrop-filter: blur(3px);
    }

    dialog img {
      display: block;
      max-width: 90vw;
      max-height: 85vh;
    }

    .modal-bar {
      padding: 10px 16px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--border);
      font-size: 0.9rem;
      font-weight: 600;
    }

    .modal-bar button {
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      border-radius: 6px;
      padding: 4px 10px;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <header>
    <div class="title-group">
      <h1>Investopedia SMA — Live Capture Stream</h1>
      <p>Appending <code>1.png</code>, <code>2.png</code>, <code>3.png</code>... in real time</p>
    </div>
    <div class="status-pill">
      <span class="dot"></span>
      <span id="count">0 captures</span>
    </div>
  </header>

  <main>
    <div id="grid" class="grid"></div>
  </main>

  <dialog id="lightbox">
    <div class="modal-bar">
      <span id="modal-title"></span>
      <button id="close-modal" type="button">Close</button>
    </div>
    <img id="modal-img" alt="Expanded screenshot" />
  </dialog>

  <script>
    const grid = document.getElementById("grid");
    const countEl = document.getElementById("count");
    const rendered = new Set();
    const lightbox = document.getElementById("lightbox");
    const modalImg = document.getElementById("modal-img");
    const modalTitle = document.getElementById("modal-title");

    document.getElementById("close-modal").addEventListener("click", () => lightbox.close());
    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox) lightbox.close();
    });

    function appendCapture(n, url) {
      if (rendered.has(n)) return;
      rendered.add(n);

      const card = document.createElement("article");
      card.className = "card";

      const header = document.createElement("div");
      header.className = "card-header";
      header.innerHTML = \`<span>Snapshot #\${n}</span><span class="badge">\${n}.png</span>\`;

      const img = document.createElement("img");
      img.src = \`\${url}?t=\${Date.now()}\`;
      img.alt = \`Capture \${n}.png\`;
      img.loading = "lazy";
      img.addEventListener("click", () => {
        modalTitle.textContent = \`\${n}.png\`;
        modalImg.src = img.src;
        lightbox.showModal();
      });

      card.append(header, img);
      grid.appendChild(card);
      countEl.textContent = \`\${rendered.size} capture\${rendered.size === 1 ? "" : "s"}\`;
    }

    const source = new EventSource("/events");
    source.onmessage = (event) => {
      const data = JSON.parse(event.data);
      appendCapture(data.n, data.url);
    };
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === "/stream") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(VIEWER_HTML);
    return;
  }

  if (url.pathname === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    // Send existing captures first so late-connecting viewers catch up
    for (const num of capturedNumbers) {
      res.write(`data: ${JSON.stringify({ n: num, url: `/images/${num}.png` })}\n\n`);
    }

    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  if (url.pathname.startsWith("/images/")) {
    const fileName = path.basename(url.pathname);
    if (!/^\d+\.png$/.test(fileName)) {
      res.writeHead(400);
      res.end("Invalid image name");
      return;
    }

    const filePath = path.join(OUT_DIR, fileName);
    try {
      const data = await fsp.readFile(filePath);
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
    return;
  }

  res.writeHead(302, { Location: "/stream" });
  res.end();
});

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}/stream`);
});

const browser = await puppeteer.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox"],
});

const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });

// Save initial blank HTML and screenshot immediately as 1.html and 1.png
await saveSnapshot(page, n);

// Start navigation without awaiting completion so snapshots run every second
page.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});

const intervalId = setInterval(async () => {
  if (isCapturing) return;
  isCapturing = true;
  try {
    const nextIndex = ++n;
    await saveSnapshot(page, nextIndex);
  } finally {
    isCapturing = false;
  }
}, 1000);

process.on("SIGINT", async () => {
  clearInterval(intervalId);
  await browser.close();
  server.close();
  process.exit(0);
});