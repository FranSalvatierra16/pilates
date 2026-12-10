import { chromium } from 'playwright';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pages = ['suspenso', 'top3', 'top10'];

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1080, height: 1920 },
  deviceScaleFactor: 1,
});

for (const name of pages) {
  const page = await context.newPage();
  const file = path.join(__dirname, `${name}.html`);
  await page.goto(`file://${file}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  const out = path.join(__dirname, `${name}.png`);
  await page.screenshot({ path: out, type: 'png', clip: { x: 0, y: 0, width: 1080, height: 1920 } });
  console.log('OK', out);
  await page.close();
}

await browser.close();
