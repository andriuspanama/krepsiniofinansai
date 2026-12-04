// Kas savaitę: patikrina, ar veikia logotipų, žaidėjų nuotraukų, profilių ir arenų nuotraukų nuorodos.
// Nieko netaiso – tik praneša: atidaro (arba papildo komentaru) GitHub issue „Broken links report“.
// Jei Wikipedia / Wikimedia failas buvo pervadintas ar perkeltas, pasiūlo naują nuorodą.
// Paleidimas: node check_links.mjs   (GitHub Actions: .github/workflows/links.yml)
// DRY_RUN=1 – ataskaita tik į žurnalą (be issue).
import { readFile, appendFile } from "node:fs/promises";

const SHEET_ID = "1Qt4ijFGDmvoLLHb-gCbcAF9KGts6ZC-RHwWzQw68cZI";
const GID = { salaries: "207447642", arenas: "1702954231" };
const UA = "krepsiniofinansai-link-check/1.0 (https://github.com/andriuspanama/krepsiniofinansai)";
const ISSUE_TITLE = "Broken links report";
const ASSIGNEES = (process.env.REPORT_ASSIGNEES || "").split(",").map(s => s.trim()).filter(Boolean);
const DRY = process.env.DRY_RUN === "1";
const sleep = ms => new Promise(r => setTimeout(r, ms));

function csv(t) {
  const out = []; let row = [], cur = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur); out.push(row); row = []; cur = ""; }
    else if (c !== "\r") cur += c;
  }
  if (cur || row.length) { row.push(cur); out.push(row); }
  return out;
}
async function sheet(gid) {
  const r = await fetch(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${gid}`, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`Sheet gid ${gid}: HTTP ${r.status}`);
  return csv(await r.text());
}
// stulpelis pagal antraštę (antraštės eilutė – ta, kurioje yra `anchor`)
function cols(rows, anchor, wanted) {
  const hi = rows.findIndex(r => r.some(c => c.trim() === anchor));
  if (hi < 0) return { hi: -1 };
  const h = rows[hi].map(c => c.trim().toLowerCase());
  return { hi, ...Object.fromEntries(Object.entries(wanted).map(([k, re]) => [k, h.findIndex(x => re.test(x))])) };
}

// ---------- 1. surenkamos nuorodos ----------
const items = new Map();   // url -> { url, kind, who:Set }
const add = (kind, who, url) => {
  url = String(url || "").trim();
  if (!/^https?:\/\//i.test(url)) return;
  const it = items.get(url) || { url, kind, who: new Set() };
  if (who) it.who.add(who);
  items.set(url, it);
};
const logos = JSON.parse(await readFile("logos.json", "utf8"));
for (const [k, u] of Object.entries(logos)) add("Logo (logos.json)", k, u);
const photos = JSON.parse(await readFile("players_photos.json", "utf8"));
for (const [k, u] of Object.entries(photos)) if (u) add("Player photo (players_photos.json)", k, u);
{
  const R = await sheet(GID.salaries), c = cols(R, "Role", { name: /^name$/, team: /^team$/, season: /^season$/, photo: /^photo$/, prof: /^profile/ });
  for (const r of R.slice(c.hi + 1)) {
    const who = `${(r[c.name] || "").trim()} (${(r[c.team] || "").trim()} ${(r[c.season] || "").trim()})`;
    if (c.photo >= 0) add("Player photo (Player Salaries, Photo)", who, r[c.photo]);
    if (c.prof >= 0) add("Profile link (Player Salaries)", who, r[c.prof]);
  }
}
{
  const R = await sheet(GID.arenas), c = cols(R, "Arena", { arena: /^arena$/, side: /^side photo/, inner: /^interior photo/ });
  for (const r of R.slice(c.hi + 1)) {
    const who = (r[c.arena] || "").trim();
    if (c.side >= 0) add("Arena photo (Arenas, Side photo)", who, r[c.side]);
    if (c.inner >= 0) add("Arena photo (Arenas, Interior photo)", who, r[c.inner]);
  }
}
const all = [...items.values()];
console.log(`Links to check: ${all.length}`);

// ---------- 2. tikrinama ----------
// broken  – 404 / 410 / domenas neegzistuoja (tikrai neveikia)
// blocked – svetainė neįleidžia robotų (401/403/429, Cloudflare) – nežinoma, ar veikia; tik suskaičiuojama
// error   – laikinos klaidos (5xx, laiko limitas) – bandoma dar kartą, jei nepavyksta, tik suskaičiuojama
async function probe(url) {
  let last = "error";
  for (let i = 0; i < 2; i++) {
    for (const method of ["HEAD", "GET"]) {
      try {
        const r = await fetch(url, { method, redirect: "follow", headers: { "User-Agent": UA, Accept: "*/*" }, signal: AbortSignal.timeout(25000) });
        try { await r.body?.cancel(); } catch (e) {}
        if (r.ok) return { st: "ok", code: r.status };
        if (r.status === 404 || r.status === 410) { if (method === "GET") return { st: "broken", code: r.status }; continue; }
        if ([401, 403, 429].includes(r.status)) { last = "blocked"; if (method === "GET") return { st: "blocked", code: r.status }; continue; }
        if (r.status === 405 || r.status === 400 || r.status === 501) continue;   // HEAD nepalaikomas – bandoma GET
        last = "error";
      } catch (e) {
        const msg = String(e?.cause?.code || e?.message || e);
        if (/ENOTFOUND|EAI_AGAIN/.test(msg) && i === 1) return { st: "broken", code: "domain not found" };
        last = "error";
      }
    }
    await sleep(3000);
  }
  return { st: last, code: "" };
}
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };
const LIMIT = { "proballers.com": 2 };            // lėčiau ten, kur svetainė jautri
const running = {};
async function withHost(u, fn) {
  const h = hostOf(u), max = LIMIT[h] || 4;
  while ((running[h] || 0) >= max) await sleep(150);
  running[h] = (running[h] || 0) + 1;
  try { return await fn(); } finally { running[h]--; if (LIMIT[h]) await sleep(400); }
}
// Wikimedia failai tikrinami per API po 50 (tiesioginės užklausos greitai gauna 429 „per daug užklausų“)
const WM = /\/wikipedia\/(commons|[a-z]{2,3})\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+)/i;
const wiki = all.filter(it => /(^|\.)wikimedia\.org$/.test(hostOf(it.url)) && WM.test(it.url));
{
  const groups = {};
  for (const it of wiki) { const [, proj, f] = WM.exec(it.url); it.file = decodeURIComponent(f).replace(/_/g, " "); (groups[proj] = groups[proj] || []).push(it); }
  for (const [proj, L] of Object.entries(groups)) {
    const host = proj === "commons" ? "commons.wikimedia.org" : `${proj}.wikipedia.org`;
    for (let i = 0; i < L.length; i += 50) {
      const part = L.slice(i, i + 50), titles = [...new Set(part.map(it => "File:" + it.file))];
      let j = null;
      for (let k = 0; k < 3 && !j; k++) {
        try { const r = await fetch(`https://${host}/w/api.php?action=query&format=json&redirects=1&prop=imageinfo&iiprop=url&iiurlwidth=330&titles=${encodeURIComponent(titles.join("|"))}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30000) }); if (r.ok) j = await r.json(); } catch (e) {}
        if (!j) await sleep(5000);
      }
      if (!j) { part.forEach(it => Object.assign(it, { st: "error", code: "" })); continue; }
      const back = {};
      (j.query?.normalized || []).forEach(x => back[x.to] = x.from);
      (j.query?.redirects || []).forEach(x => back[x.to] = back[x.from] || x.from);
      const info = {};
      Object.values(j.query?.pages || {}).forEach(p => { info[back[p.title] || p.title] = p; if (back[p.title]) info[p.title] = p; });
      for (const it of part) {
        const p = info["File:" + it.file];
        const ii = p?.imageinfo?.[0];
        if (!ii) Object.assign(it, { st: "broken", code: "file not found" });
        else if (decodeURIComponent(ii.url.split("?")[0].split("/").pop()).replace(/_/g, " ") !== it.file) {
          const r = await probe(it.url);   // failas pervadintas – ar sena nuoroda dar veikia?
          Object.assign(it, r.st === "ok" ? r : { st: "broken", code: "file renamed", sug: (/\/thumb\//.test(it.url) ? (ii.thumburl || ii.url) : ii.url).split("?")[0] });
        } else Object.assign(it, { st: "ok", code: 200 });
      }
      await sleep(300);
    }
  }
}
let done = 0;
const queue = all.filter(it => !it.st);
await Promise.all(Array.from({ length: 12 }, async () => {
  while (queue.length) {
    const it = queue.shift();
    Object.assign(it, await withHost(it.url, () => probe(it.url)));
    if (++done % 500 === 0) console.log(`  ${done}/${all.length}`);
  }
}));

// ---------- 3. Wikimedia: ar failas pervadintas / perkeltas ----------
async function wikiSuggest(url) {
  const m = /\/wikipedia\/(commons|[a-z]{2,3})\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+)/i.exec(url);
  if (!m) return "";
  const file = decodeURIComponent(m[2]);
  const hosts = m[1] === "commons" ? ["commons.wikimedia.org"] : [`${m[1]}.wikipedia.org`, "commons.wikimedia.org"];
  for (const h of hosts) {
    try {
      const r = await fetch(`https://${h}/w/api.php?action=query&format=json&redirects=1&prop=imageinfo&iiprop=url&iiurlwidth=330&titles=${encodeURIComponent("File:" + file)}`, { headers: { "User-Agent": UA } });
      const j = await r.json();
      const p = Object.values(j?.query?.pages || {})[0];
      const ii = p?.imageinfo?.[0];
      if (ii) {
        const nu = /\/thumb\//.test(url) ? (ii.thumburl || ii.url) : ii.url;
        if (nu && nu.split("?")[0] !== url.split("?")[0]) return nu.split("?")[0];
      }
    } catch (e) {}
  }
  return "";
}
const broken = all.filter(it => it.st === "broken");
for (const it of broken) if (/wikimedia\.org/.test(it.url) && !it.sug) it.sug = await wikiSuggest(it.url);

// ---------- 4. ataskaita ----------
const count = st => all.filter(i => i.st === st).length;
const byHostCount = st => Object.entries(all.filter(i => i.st === st).reduce((a, i) => (a[hostOf(i.url)] = (a[hostOf(i.url)] || 0) + 1, a), {})).sort((a, b) => b[1] - a[1]).map(([h, n]) => `${h} (${n})`).join(", ");
const esc = s => String(s).replace(/\|/g, "\\|");
const date = new Date().toISOString().slice(0, 10);
let md = `**Link check ${date}** — checked ${all.length} links: ${count("ok")} OK, **${broken.length} broken**, ${count("blocked")} could not be checked (site blocks bots), ${count("error")} temporary errors.\n\n`;
if (broken.length) {
  const kinds = [...new Set(broken.map(i => i.kind))];
  for (const k of kinds) {
    const L = broken.filter(i => i.kind === k);
    md += `### ${k} — ${L.length}\n\n| Used by | Link | Status | Suggested new link |\n|---|---|---|---|\n`;
    for (const i of L) {
      const who = [...i.who];
      md += `| ${esc(who.slice(0, 3).join("; "))}${who.length > 3 ? ` +${who.length - 3}` : ""} | ${esc(i.url)} | ${i.code} | ${i.sug ? esc(i.sug) : ""} |\n`;
    }
    md += "\n";
  }
  md += `Nothing was changed automatically. Fix the links in the sheet or in logos.json / players_photos.json.\n`;
} else md += "No broken links found.\n";
if (count("blocked")) md += `\n<sub>Could not check (site blocks bots): ${byHostCount("blocked")}</sub>\n`;
if (count("error")) md += `\n<sub>Temporary errors: ${byHostCount("error")}</sub>\n`;
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, md);

// ---------- 5. GitHub issue ----------
if (DRY || !process.env.GITHUB_TOKEN) { console.log(DRY ? "DRY_RUN: issue not touched." : "No GITHUB_TOKEN: issue not touched."); process.exit(0); }
const API = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}`;
const gh = async (path, method = "GET", body) => {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": UA }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`GitHub ${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
};
const open = (await gh(`/issues?state=open&per_page=100`)).find(i => i.title === ISSUE_TITLE && !i.pull_request);
if (broken.length) {
  if (open) { await gh(`/issues/${open.number}/comments`, "POST", { body: md }); console.log(`Commented on issue #${open.number}`); }
  else { const i = await gh(`/issues`, "POST", { title: ISSUE_TITLE, body: md, assignees: ASSIGNEES }); console.log(`Opened issue #${i.number}`); }
} else if (open) {
  await gh(`/issues/${open.number}/comments`, "POST", { body: md });
  await gh(`/issues/${open.number}`, "PATCH", { state: "closed" });
  console.log(`All links OK – closed issue #${open.number}`);
}
