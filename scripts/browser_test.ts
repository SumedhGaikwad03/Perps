import puppeteer from "puppeteer-core";

const CHROME_PATH = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const ARTIFACT_DIR = "C:\\Users\\777su\\.gemini\\antigravity\\brain\\fc3eb10b-4919-4da9-948d-982b8b5b7704";

async function runBrowserTest() {
  console.log("Launching headless Chrome...");
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--window-size=1440,900"],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });

  const consoleLogs: string[] = [];
  const consoleErrors: string[] = [];
  const networkErrors: string[] = [];

  page.on("console", (msg) => {
    const text = msg.text();
    const type = msg.type();
    consoleLogs.push(`[${type}] ${text}`);
    if (type === "error") {
      consoleErrors.push(text);
    }
  });

  page.on("pageerror", (err) => {
    consoleErrors.push(`[PAGE ERROR] ${err.toString()}`);
  });

  page.on("response", (res) => {
    if (res.status() >= 400) {
      networkErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  console.log("Navigating to http://localhost:5173/...");
  await page.goto("http://localhost:5173/", { waitUntil: "networkidle0", timeout: 15000 });

  console.log("Waiting 6 seconds for live data streams...");
  await new Promise((r) => setTimeout(r, 6000));

  // Screenshot 1: Initial state
  const screen1Path = `${ARTIFACT_DIR}\\test_headless_initial.png`;
  await page.screenshot({ path: screen1Path, fullPage: false });
  console.log("Initial screenshot saved to:", screen1Path);

  // Extract DOM data
  const domInfo = await page.evaluate(() => {
    const pageText = document.body.innerText;

    // Check Orderbook rows
    const askRows = Array.from(document.querySelectorAll(".text-ask")).map((el) => el.textContent?.trim());
    const bidRows = Array.from(document.querySelectorAll(".text-bid")).map((el) => el.textContent?.trim());

    // Check Order Entry default price
    const priceInput = (document.querySelector('input[type="text"], input[type="number"]') as HTMLInputElement)?.value;

    return {
      title: document.title,
      askCount: askRows.length,
      bidCount: bidRows.length,
      sampleAsks: askRows.slice(0, 5),
      sampleBids: bidRows.slice(0, 5),
      priceInput,
      headerTextSnippet: pageText.slice(0, 500).replace(/\n+/g, " | "),
    };
  });

  console.log("\n--- DOM Inspection ---");
  console.log("Page Title:", domInfo.title);
  console.log("Asks detected:", domInfo.askCount, "Sample asks:", domInfo.sampleAsks);
  console.log("Bids detected:", domInfo.bidCount, "Sample bids:", domInfo.sampleBids);
  console.log("Order Entry price input:", domInfo.priceInput);
  console.log("Header snippet:", domInfo.headerTextSnippet);

  // Test Recent Trades Tab
  console.log("\n--- Testing Recent Trades Tab Click ---");
  const tradesTabClicked = await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll("button, span, div"));
    const tradeTab = tabs.find((el) => el.textContent?.trim() === "Recent Trades");
    if (tradeTab) {
      (tradeTab as HTMLElement).click();
      return true;
    }
    return false;
  });
  console.log("Recent Trades tab clicked:", tradesTabClicked);

  await new Promise((r) => setTimeout(r, 2000));

  const tradesCount = await page.evaluate(() => {
    return document.querySelectorAll(".text-bid, .text-ask").length;
  });
  console.log("Trade rows detected in trade tape:", tradesCount);

  // Screenshot 2: Recent Trades state
  const screen2Path = `${ARTIFACT_DIR}\\test_headless_trades.png`;
  await page.screenshot({ path: screen2Path, fullPage: false });
  console.log("Trades screenshot saved to:", screen2Path);

  console.log("\n--- Console Errors Check ---");
  console.log("Total console errors:", consoleErrors.length);
  if (consoleErrors.length > 0) {
    console.log("Console errors:", consoleErrors);
  }

  console.log("\n--- Network Errors Check ---");
  console.log("Total network errors (4xx/5xx):", networkErrors.length);
  if (networkErrors.length > 0) {
    console.log("Network errors:", networkErrors);
  }

  console.log("\n--- Sample Console Logs (First 15) ---");
  console.log(consoleLogs.slice(0, 15).join("\n"));

  await browser.close();
  console.log("\nBrowser test completed successfully!");
}

runBrowserTest().catch(console.error);
