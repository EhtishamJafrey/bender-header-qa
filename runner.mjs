// runner.mjs — runs Playwright header QA for a Bender run and posts
// per-site results back to the header-qa-callback edge function.
//
// Env vars required (set as GitHub Actions secrets):
//   RUN_ID, SITES_JSON            (inputs, passed through env by the workflow)
//   LOVABLE_API_KEY               (Lovable AI Gateway — Gemini)
//   CALLBACK_URL                  (https://<project-ref>.supabase.co/functions/v1/header-qa-callback)
//   CALLBACK_TOKEN                (matches HEADER_QA_CALLBACK_TOKEN edge secret)

import { chromium } from "playwright";

const AI_URL = "https://ai.gateway.lovable.dev/v1/chat/completions";
const MODEL = "google/gemini-2.5-pro";

const RUN_ID = process.env.RUN_ID;
const SITES = JSON.parse(process.env.SITES_JSON || "[]");
const LOVABLE = process.env.LOVABLE_API_KEY;
const CALLBACK_URL = process.env.CALLBACK_URL;
const CALLBACK_TOKEN = process.env.CALLBACK_TOKEN;

if (!RUN_ID || !SITES.length || !LOVABLE || !CALLBACK_URL || !CALLBACK_TOKEN) {
  console.error("Missing required env / inputs");
  process.exit(1);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function detectStore(url, kbs) {
  const u = url.toLowerCase();
  for (const kb of kbs) {
    for (const kw of kb.keywords || []) if (u.includes(String(kw).toLowerCase())) return kb;
  }
  return null;
}

function isInteractionKey(key) {
  return [
    "cart","search_icon","help_icon","account_icon","login","logo",
    "home_link","customer_care","help_center","about_us","nav_shapewear",
    "nav_bras","nav_underwear","nav_community","shop_menu","nav_about",
    "face_body_menu","mobile_menu","hamburger",
  ].includes(key);
}

function getContainerFor(key) {
  const map = {
    cart: "cart_drawer",
    search_icon: "search_input",
    help_icon: "help_dropdown_items",
    nav_shapewear: "shapewear_menu",
    nav_community: "community_menu",
    nav_bras: "bras_menu",
    nav_about: "about_menu",
    face_body_menu: "face_body_menu",
    nav_underwear: "underwear_menu",
    shop_menu: "shop_menu",
  };
  return map[key] ?? null;
}

async function uploadShot(runId, siteId, name, buf) {
  const payload = {
    run_id: runId,
    event: "upload_screenshot",
    site_id: siteId,
    name,
    data: Buffer.from(buf).toString("base64"),
  };
  const res = await fetch(CALLBACK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-callback-token": CALLBACK_TOKEN },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Screenshot upload failed [${res.status}]: ${txt.slice(0, 200)}`);
  }
  const json = await res.json();
  if (!json.url) throw new Error("Screenshot upload did not return a URL");
  return json.url;
}

async function runScenario(runId, siteId, url, kb) {
  const browser = await chromium.launch({ headless: true });
  const labels = [], urls = [], steps = [];
  let links = [], htmlSnippet = "", markdown = "";

  try {
    const selectors = kb?.selectors ?? {};

    const desktop = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      deviceScaleFactor: 1,
    });
    const page = await desktop.newPage();

    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    if (!resp || resp.status() >= 400) throw new Error(`Page load: ${resp?.status() ?? "no response"}`);
    await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
    await sleep(1500);

    const addShot = async (name, label, buf) => {
      const u = await uploadShot(runId, siteId, name, buf);
      labels.push(label);
      urls.push(u);
      return u;
    };

    await addShot("desktop_baseline", "Desktop header viewport at page load (top of page, above the fold)", await page.screenshot({ type: "png" }));
    await page.evaluate(() => window.scrollTo(0, 800));
    await sleep(800);
    await addShot("desktop_scrolled", "Desktop header after scroll (sticky/collapsed header state)", await page.screenshot({ type: "png" }));
    await addShot("desktop_fullpage", "Desktop full page overview (entire page, long)", await page.screenshot({ type: "png", fullPage: true }));

    links = await page.evaluate(() =>
      Array.from(document.querySelectorAll("a[href]")).map((a) => a.href).filter(Boolean),
    );
    htmlSnippet = await page.evaluate(() => {
      const header = document.querySelector("header") || document.querySelector("[class*='header' i]") || document.body;
      return header ? header.innerHTML.slice(0, 12000) : "";
    });
    markdown = await page.evaluate(() => {
      const header = document.querySelector("header") || document.querySelector("[class*='header' i]") || document.body;
      return header ? header.innerText.slice(0, 12000) : "";
    });

    for (const [key, value] of Object.entries(selectors)) {
      if (!isInteractionKey(key)) continue;
      const cfg = typeof value === "string" ? { selector: value, action: "click" } : value;
      const containerName = getContainerFor(key);
      const containerSelector = containerName ? selectors[containerName] : undefined;

      let status = "ok", error = "";
      try {
        const locator = page.locator(cfg.selector).first();
        await locator.waitFor({ state: "visible", timeout: 5000 });
        if (cfg.action === "hover") { await locator.hover(); await sleep(700); }
        else { await locator.click(); await sleep(800); }

        let shot;
        if (typeof containerSelector === "string") {
          const container = page.locator(containerSelector).first();
          await container.waitFor({ state: "visible", timeout: 4000 }).catch(() => {});
          shot = await container.screenshot({ type: "png" }).catch(async () => await page.screenshot({ type: "png" }));
        } else {
          shot = await page.screenshot({ type: "png" });
        }

        await addShot(
          `desktop_${key}`,
          `Desktop ${key.replace(/_/g, " ")} (${cfg.action === "hover" ? "hovered" : "clicked"}${containerSelector ? ", container visible" : ""})`,
          shot,
        );

        if (["cart","login","search_icon","account_icon"].includes(key)) {
          const closers = [selectors["close_cart"], selectors["close_side_cart"], "[aria-label*='close' i]", "[data-testid*='close' i]"].filter((s) => typeof s === "string");
          for (const cls of closers) {
            const close = page.locator(cls).first();
            if (await close.isVisible().catch(() => false)) { await close.click().catch(() => {}); await sleep(400); break; }
          }
          await page.keyboard.press("Escape").catch(() => {});
          await sleep(300);
        }
      } catch (e) {
        status = "error";
        error = String(e).slice(0, 200);
        try {
          await addShot(`desktop_${key}`, `Desktop ${key.replace(/_/g, " ")} — FAILED (${error})`, await page.screenshot({ type: "png" }));
        } catch {}

        steps.push({ name: `desktop_${key}`, action: cfg.action, selector: cfg.selector, status, error, label: labels[labels.length - 1] ?? `desktop_${key}` });
      }

      await page.close();
      await desktop.close();

      const mobile = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.0.0 Mobile/15E148 Safari/604.1",
        deviceScaleFactor: 2,
      });
      const mPage = await mobile.newPage();
      await mPage.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      await mPage.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
      await sleep(1500);

      await addShot("mobile_baseline", "Mobile header viewport at page load (iPhone size)", await mPage.screenshot({ type: "png" }));
      await mPage.evaluate(() => window.scrollTo(0, 600));
      await sleep(700);
      await addShot("mobile_scrolled", "Mobile header after scroll (sticky/collapsed state)", await mPage.screenshot({ type: "png" }));

      const mobileMenuSelector = selectors["mobile_menu"] || selectors["hamburger"] || "[aria-label*='menu' i]";
      try {
        const menu = mPage.locator(typeof mobileMenuSelector === "string" ? mobileMenuSelector : "[aria-label*='menu' i]").first();
        await menu.waitFor({ state: "visible", timeout: 3000 });
        await menu.click();
        await sleep(800);
        await addShot("mobile_menu_open", "Mobile menu / drawer opened", await mPage.screenshot({ type: "png" }));
        steps.push({ name: "mobile_menu_open", action: "click", selector: typeof mobileMenuSelector === "string" ? mobileMenuSelector : undefined, status: "ok", label: labels[labels.length - 1] ?? "mobile_menu_open" });
        await mPage.keyboard.press("Escape").catch(() => {});
        await sleep(300);
      } catch {}

      await mPage.close();
      await mobile.close();
    }
  } finally {
    await browser.close();
  }

  return { labels, urls, links, htmlSnippet, markdown, steps };
}

async function analyze(url, kb, trace) {
  const system = `You are a strict senior QA auditor for e-commerce site headers. You are given the URL, a real Playwright interaction trace (baseline + scroll + fullpage + hover/click screenshots), the list of links found on the page, a header HTML snippet, and a store-specific checklist.

Return STRICT JSON ONLY, no prose:
{
  "status": "pass" | "fail" | "blocked",
  "checks": [ { "id": "<short check id>", "name": "<human readable check name>", "status": "pass" | "fail" | "blocked", "notes": "<one line explanation>" } ],
  "alerts": [ { "severity": "critical" | "high" | "medium" | "low", "check": "<check id>", "title": "<short bug title>", "message": "<what failed>", "evidence": "<observed>", "steps_to_reproduce": ["<step 1>","<step 2>"], "expected": "<expected>", "actual": "<actual>", "screenshot_index": 0 } ]
}

Rules:
1. Evaluate EVERY numbered checklist item and emit one entry in checks[] per item.
2. For every fail/blocked check, emit a matching alert with the same check id and screenshot_index pointing at the best evidence screenshot.
3. Do NOT emit alerts for passing checks.
4. For interactive checks use the real trace screenshots.
5. Overall status: pass only if ALL pass; fail if any fail; blocked if the page didn't load.`;

  const kbBlock = kb
    ? `STORE: ${kb.brand} (${kb.store_code})\n\nSELECTORS:\n${JSON.stringify(kb.selectors, null, 2)}\n\nCHECKLIST:\n${kb.content}`
    : "STORE: UNKNOWN. Apply generic header checks.";
  const stepList = trace.labels.map((label, i) => `  [${i}] ${label}${trace.steps[i] ? ` (status: ${trace.steps[i].status})` : ""}`).join("\n");
  const userText = `URL: ${url}\n\n${kbBlock}\n\n---TRACE---\n${stepList}\n\n---MD---\n${trace.markdown.slice(0, 6000)}\n\n---HTML---\n${trace.htmlSnippet.slice(0, 8000)}\n\n---LINKS---\n${trace.links.slice(0, 250).join("\n")}`;

  const userContent = [{ type: "text", text: userText }];
  for (const u of trace.urls) if (u) userContent.push({ type: "image_url", image_url: { url: u } });

  async function callAI(nudge = "") {
    const content = nudge ? [...userContent, { type: "text", text: nudge }] : userContent;
    const res = await fetch(AI_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${LOVABLE}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "system", content: system }, { role: "user", content }], response_format: { type: "json_object" } }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`AI ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
    return data?.choices?.[0]?.message?.content ?? "";
  }
  function extractJson(text) {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidates = [fenced?.[1], text.match(/\{[\s\S]*\}/)?.[0]].filter(Boolean);
    for (const c of candidates) { try { return JSON.parse(c); } catch {} }
    return null;
  }

  let text = await callAI();
  let parsed = extractJson(text);
  if (!parsed) { text = await callAI("Return ONLY the JSON object. No prose, no fences."); parsed = extractJson(text); }
  if (!parsed) {
    return { status: "blocked", checks: [], alerts: [{ severity: "critical", check: "ai_response", title: "AI analysis unavailable", message: "No valid JSON", evidence: text.slice(0, 300), steps_to_reproduce: [`Open ${url}`, "Re-run"], expected: "JSON verdict", actual: "non-JSON", screenshot_index: 0 }] };
  }
  const status = String(parsed.status ?? "blocked").toLowerCase();
  const checks = Array.isArray(parsed.checks) ? parsed.checks : [];
  const raw = Array.isArray(parsed.alerts) ? parsed.alerts : [];
  const maxIdx = Math.max(0, trace.urls.length - 1);
  const alerts = raw.map((a) => {
    let idx = typeof a.screenshot_index === "number" ? a.screenshot_index : 0;
    if (!Number.isFinite(idx) || idx < 0) idx = 0;
    if (idx > maxIdx) idx = maxIdx;
    return { ...a, screenshot_index: idx };
  });
  const finalStatus = alerts.length > 0 && status === "pass" ? "fail" : status;
  return { status: finalStatus, checks, alerts };
}

async function postCallback(payload) {
  const res = await fetch(CALLBACK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-callback-token": CALLBACK_TOKEN },
    body: JSON.stringify(payload),
  });
  if (!res.ok) console.error("callback error", res.status, await res.text());
}

async function fetchKBs() {
  const res = await fetch(CALLBACK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-callback-token": CALLBACK_TOKEN },
    body: JSON.stringify({ run_id: RUN_ID, event: "list_kbs" }),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`KB list failed [${res.status}]: ${txt.slice(0, 200)}`);
  }
  return (await res.json()).kbs ?? [];
}

async function main() {
  const kbs = await fetchKBs();
  await postCallback({ run_id: RUN_ID, event: "run_started" });

  const CONCURRENCY = 2;
  for (let i = 0; i < SITES.length; i += CONCURRENCY) {
    const batch = SITES.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async ({ site_id, url }) => {
      await postCallback({ run_id: RUN_ID, event: "site_running", site_id });
      try {
        const kb = detectStore(url, kbs ?? []);
        const trace = await runScenario(RUN_ID, siteId, url, kb);
        const result = await analyze(url, kb, trace);
        await postCallback({
          run_id: RUN_ID,
          event: "site_result",
          site: {
            site_id,
            status: result.status,
            alerts: result.alerts,
            checks: result.checks,
            screenshot_urls: trace.urls,
            screenshot_labels: trace.labels,
            interaction_trace: trace.steps,
            store_code: kb?.store_code ?? null,
          },
        });
      } catch (e) {
        await postCallback({
          run_id: RUN_ID,
          event: "site_result",
          site: {
            site_id,
            status: "blocked",
            alerts: [{ severity: "critical", check: "processing", message: String(e).slice(0, 500) }],
            checks: [],
          },
        });
      }
    }));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

