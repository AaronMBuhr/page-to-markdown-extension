const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { chromium } = require('playwright');
const { Parser } = require('commonmark');

const root = path.resolve(__dirname, '..');
const fixtureUrl = 'https://www.techspot.com/bestof/pc-games-26-27/';
const emptySvg = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2016%209'%3E%3C/svg%3E";
const transparentGif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const redSvg = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>');
let browser;
let extensionScripts;
let techspotHtml;
let techspotExpected;

before(async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
  extensionScripts = (await Promise.all(manifest.content_scripts[0].js.map(file =>
    fs.readFile(path.join(root, file), 'utf8')
  ))).join('\n');
  techspotHtml = await fs.readFile(path.join(__dirname, 'fixtures/techspot-images.html'), 'utf8');
  techspotExpected = JSON.parse(await fs.readFile(path.join(__dirname, 'fixtures/techspot-images.expected.json'), 'utf8'));
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); });

async function routeFixture(page, html, { loadImages = false } = {}) {
  // Every request is handled locally, including requests made by the full
  // capture. Tests never run captured scripts or contact the original website.
  await page.route('**/*', async route => {
    if (route.request().isNavigationRequest() && route.request().frame() === page.mainFrame()) {
      await route.fulfill({
        contentType: 'text/html; charset=utf-8', body: html,
        headers: { 'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src ${loadImages ? 'https: data: blob:' : "'none'"}` }
      });
    } else if (loadImages && route.request().resourceType() === 'image') {
      const small = route.request().url().includes('preview');
      const size = small ? 8 : 640;
      await route.fulfill({ contentType: 'image/svg+xml', body:
        `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="100%" height="100%" fill="red"/></svg>` });
    } else {
      await route.abort();
    }
  });
}

async function openPage(t, html, options = {}) {
  const context = await browser.newContext({ viewport: options.viewport || { width: 800, height: 600 }, deviceScaleFactor: 1 });
  t.after(() => context.close());
  const page = await context.newPage();
  await routeFixture(page, html, options);
  await page.goto(fixtureUrl);
  await page.evaluate(() => {
    window.__exportTest = {};
    window.chrome = { runtime: { onMessage: { addListener(listener) { window.__exportTest.listener = listener; } } } };
    URL.createObjectURL = blob => {
      window.__exportTest.blob = blob;
      return 'blob:https://www.techspot.com/test-download';
    };
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = function () {
      window.__exportTest.filename = this.download;
    };
  });
  // Run precisely the scripts (and order) declared by the extension manifest.
  await page.evaluate(extensionScripts);
  return page;
}

async function convert(page) {
  const result = await page.evaluate(async () => {
    const before = document.documentElement.outerHTML;
    let response;
    window.__exportTest.listener({ type: 'convert-page-to-markdown' }, {}, value => { response = value; });
    return {
      response, filename: window.__exportTest.filename,
      markdown: await window.__exportTest.blob?.text(),
      unchanged: before === document.documentElement.outerHTML
    };
  });
  assert.equal(result.response.ok, true, result.response.error);
  assert.equal(result.unchanged, true, 'Conversion must not change the live page');
  return result;
}

function imageDestinations(markdown) {
  const walker = new Parser().parse(markdown).walker();
  const destinations = [];
  let event;
  while ((event = walker.next())) {
    if (event.entering && event.node.type === 'image') destinations.push(event.node.destination);
  }
  return destinations;
}

function referenceCount(markdown) {
  return (markdown.match(/^\[img-[^\]]+\]:/gm) || []).length;
}

test('TechSpot: all 20 article images and five footer icons become usable Markdown images', async t => {
  const page = await openPage(t, techspotHtml);
  const result = await convert(page);
  assert.deepEqual(imageDestinations(result.markdown), techspotExpected);
  assert.equal(referenceCount(result.markdown), new Set(techspotExpected).size);
  assert.equal(result.response.unresolvedImages, 0);
  assert.doesNotMatch(result.markdown, /img-svg-3e|\[img-google\]:\s*$/m);
});

test('the original full capture preserves all non-image Markdown content', async t => {
  let html;
  let originalMarkdown;
  try {
    html = await fs.readFile(path.join(root, 'www.techspot.com_20261208-114526.dom.html'), 'utf8');
    originalMarkdown = await fs.readFile(path.join(root, 'The Best PC Games (You Should Be Playing) - TechSpot.md'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Optional original capture is absent; the checked-in image fixture still runs.');
    return;
  }
  const page = await openPage(t, html);
  const result = await convert(page);
  assert.deepEqual(imageDestinations(result.markdown), techspotExpected);
  const withoutImages = markdown => markdown.replace(/\r\n/g, '\n')
    .replace(/!\[[^\]]*\]\[[^\]]+\]/g, '')
    .replace(/^\[img-[^\]]+\]:[^\n]*\n?/gm, '').trim();
  assert.equal(withoutImages(result.markdown), withoutImages(originalMarkdown));
  assert.equal(result.response.unresolvedImages, 0);
  await fs.mkdir(path.join(root, 'test-results'), { recursive: true });
  await fs.writeFile(path.join(root, 'test-results/techspot-corrected.md'), result.markdown);
});

test('common deferred source attributes work with missing or placeholder src values', async t => {
  const attributes = ['data-src', 'data-original', 'data-lazy-src', 'data-original-src', 'data-lazy', 'data-url', 'data-flickity-lazyload'];
  const html = attributes.map((attribute, index) =>
    `<p><img ${index % 2 ? `src="${emptySvg}"` : ''} ${attribute}="/image-${index}.jpg" alt="Image ${index}"></p>`
  ).join('');
  const result = await convert(await openPage(t, html));
  assert.deepEqual(imageDestinations(result.markdown), attributes.map((_, index) => `https://www.techspot.com/image-${index}.jpg`));
  assert.equal(result.response.unresolvedImages, 0);
});

test('loaded responsive currentSrc survives cloning and wins over stale lazy attributes', async t => {
  const html = '<img src="/fallback.jpg" srcset="/small.jpg 400w, /large.jpg 1600w" sizes="375px" data-src="/stale.jpg" alt="Responsive">';
  const page = await openPage(t, html, { loadImages: true, viewport: { width: 375, height: 600 } });
  const selected = await page.locator('img').evaluate(image => image.currentSrc);
  assert.equal(selected, 'https://www.techspot.com/small.jpg');
  const result = await convert(page);
  assert.deepEqual(imageDestinations(result.markdown), [selected]);
});

test('a loaded picture uses the browser-selected crop and format', async t => {
  const html = `<picture>
    <source type="image/not-supported" srcset="/unsupported.jpg">
    <source media="(min-width: 1000px)" srcset="/desktop.jpg">
    <source type="image/webp" srcset="/phone.webp 1x, /phone-2x.webp 2x">
    <img src="/fallback.jpg" alt="Picture">
  </picture>`;
  const page = await openPage(t, html, { loadImages: true });
  const selected = await page.locator('img').evaluate(image => image.currentSrc);
  assert.equal(selected, 'https://www.techspot.com/phone.webp');
  const result = await convert(page);
  assert.deepEqual(imageDestinations(result.markdown), [selected]);
});

for (const width of [375, 1200]) {
  test(`unloaded lazy picture respects media, type, and source order at ${width}px`, async t => {
    const html = `<picture>
      <source type="image/unknown" data-srcset="/unsupported.jpg 4000w">
      <source media="(min-width: 1000px)" type="image/webp" data-srcset="/desktop-small.webp 800w, /desktop-large.webp 1600w">
      <source media="(max-width: 999px)" data-srcset="/mobile-small.jpg 1x, /mobile-large.jpg 2x">
      <img data-src="/fallback.jpg" src="${emptySvg}">
      <source data-srcset="/invalid-after-image.jpg 9000w">
    </picture>`;
    const result = await convert(await openPage(t, html, { viewport: { width, height: 600 } }));
    assert.deepEqual(imageDestinations(result.markdown), [
      'https://www.techspot.com/' + (width >= 1000 ? 'desktop-large.webp' : 'mobile-large.jpg')
    ]);
  });
}

test('srcset fallback handles densities, widths, commas in URLs, and invalid descriptors', async t => {
  const html = `<img data-srcset="/a.jpg 1x, /b.jpg 2x" data-src="/thumbnail.jpg">
    <img data-lazy-srcset="/a.jpg 300w, /b.jpg 1200w">
    <img srcset="/crop,width=1200.jpg 1200w, /small.jpg 200w">
    <img data-original-srcset="/bad.jpg 9000w 2x, /also-bad.jpg future(a,b), /good.jpg 800w">
    <img data-flickity-lazyload-srcset="/a.jpg 1x, /b.jpg 2e0x">
    <img srcset="/a.jpg, /b.jpg 2x">
    <img srcset="${redSvg} 2x, /small.jpg 1x">
    <img srcset="/bad.jpg 0w, /bad2.jpg 3x 4x, /good.jpg 640w 480h">`;
  const result = await convert(await openPage(t, html));
  assert.deepEqual(imageDestinations(result.markdown), [
    'https://www.techspot.com/b.jpg', 'https://www.techspot.com/b.jpg',
    'https://www.techspot.com/crop,width=1200.jpg', 'https://www.techspot.com/good.jpg',
    'https://www.techspot.com/b.jpg', 'https://www.techspot.com/b.jpg', redSvg,
    'https://www.techspot.com/good.jpg'
  ]);
});

test('normal unloaded and native-lazy images remain eligible', async t => {
  const result = await convert(await openPage(t,
    '<img src="/ordinary.jpg"><div style="height:10000px"></div><img src="/native-lazy.jpg" loading="lazy">'));
  assert.deepEqual(imageDestinations(result.markdown), [
    'https://www.techspot.com/ordinary.jpg', 'https://www.techspot.com/native-lazy.jpg'
  ]);
});

test('loaded previews use deferred images, while explicitly loaded images keep their selected source', async t => {
  const html = `<img class="b-lazy" src="/placeholder.jpg" data-src="/full.jpg" width="640">
    <img src="/preview.jpg" data-src="/full-preview.jpg" width="640">
    <img class="b-lazy b-loaded" src="/loaded.jpg" data-src="/stale.jpg">
    <img data-ll-status="loaded" class="b-lazy" src="/loaded-two.jpg" data-src="/stale.jpg">`;
  const result = await convert(await openPage(t, html, { loadImages: true }));
  assert.deepEqual(imageDestinations(result.markdown), [
    'https://www.techspot.com/full.jpg', 'https://www.techspot.com/full-preview.jpg',
    'https://www.techspot.com/loaded.jpg', 'https://www.techspot.com/loaded-two.jpg'
  ]);
});

test('empty SVG and transparent GIF placeholders use their actual deferred sources', async t => {
  const base64Svg = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><title>Placeholder</title></svg>').toString('base64');
  const html = [emptySvg, base64Svg, transparentGif].map((src, index) =>
    `<img src="${src}" data-src="/real-${index}.jpg">`).join('');
  const result = await convert(await openPage(t, html));
  assert.deepEqual(imageDestinations(result.markdown), [0, 1, 2].map(index => `https://www.techspot.com/real-${index}.jpg`));
});

test('real embedded SVGs and tiny icons are preserved', async t => {
  const base64Svg = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>').toString('base64');
  const html = `<img src="${redSvg}" width="16" height="16"><img src="${base64Svg}"><img src="/icon.svg" width="1" height="1">`;
  const result = await convert(await openPage(t, html));
  assert.deepEqual(imageDestinations(result.markdown), [redSvg, base64Svg, 'https://www.techspot.com/icon.svg']);
  assert.match(result.markdown, /\[img-embedded-image\]:/);
  assert.match(result.markdown, /\[img-embedded-image-2\]:/);
});

test('loaded transparent PNG placeholders are replaced while real one-pixel PNGs survive', async t => {
  const page = await openPage(t, '<img id="transparent" data-src="/full.png"><img id="opaque">', { loadImages: true });
  const opaqueSource = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const transparent = document.querySelector('#transparent');
    transparent.src = canvas.toDataURL();
    await transparent.decode();
    const context = canvas.getContext('2d');
    context.fillStyle = 'red';
    context.fillRect(0, 0, 1, 1);
    const opaque = document.querySelector('#opaque');
    opaque.src = canvas.toDataURL();
    await opaque.decode();
    return opaque.src;
  });
  const result = await convert(page);
  assert.deepEqual(imageDestinations(result.markdown), ['https://www.techspot.com/full.png', opaqueSource]);
  assert.equal(result.response.unresolvedImages, 0);
});

test('base URLs, queries, spaces, parentheses, and literal HTML entities survive Markdown parsing', async t => {
  const html = `<base href="https://cdn.example.test/articles/">
    <img src="../images/a (b).jpg?token=abc&amp;copy;=literal&amp;x=1#crop">
    <img src="//images.example.test/picture.jpg">
    <img src="../images/a%20(b).jpg?token=abc&amp;copy;=literal&amp;x=1#crop">
    <img src="/café.jpg" alt="A [label] and backslash \">`;
  const result = await convert(await openPage(t, html));
  const expected = 'https://cdn.example.test/images/a%20(b).jpg?token=abc&copy;=literal&x=1#crop';
  assert.deepEqual(imageDestinations(result.markdown), [expected,
    'https://images.example.test/picture.jpg', expected, 'https://cdn.example.test/caf%C3%A9.jpg']);
  assert.equal(referenceCount(result.markdown), 3);
});

test('adjacent noscript fallbacks recover unresolved images exactly once and preserve alt text', async t => {
  const html = `<img src="${emptySvg}" alt="Original description"><noscript><img src="/recovered.jpg" alt="Fallback description"></noscript>
    <a href="/article"><picture><img data-src="/already.jpg"></picture></a><noscript><img src="/already-alternative.jpg"></noscript>
    <img src="/same.jpg"><noscript><img src="/same.jpg"></noscript>`;
  const result = await convert(await openPage(t, html));
  assert.deepEqual(imageDestinations(result.markdown), [
    'https://www.techspot.com/recovered.jpg', 'https://www.techspot.com/already.jpg', 'https://www.techspot.com/same.jpg'
  ]);
  assert.match(result.markdown, /!\[Original description\]/);
  assert.equal(result.response.unresolvedImages, 0);
});

test('standalone noscript images and responsive fallbacks remain inert and retain distinct images', async t => {
  const html = `<img src="/ordinary.jpg"><noscript><img src="/different.jpg"></noscript>
    <p>Unrelated paragraph</p><noscript><picture>
      <source srcset="/fallback-small.jpg 300w, /fallback-large.jpg 1200w"><img src="/fallback.jpg">
    </picture><img src="/second.jpg" onerror="window.fallbackExecuted = true"><script>window.fallbackExecuted = true;</script></noscript>`;
  const page = await openPage(t, html);
  const result = await convert(page);
  assert.deepEqual(imageDestinations(result.markdown), [
    'https://www.techspot.com/ordinary.jpg', 'https://www.techspot.com/different.jpg',
    'https://www.techspot.com/fallback-large.jpg', 'https://www.techspot.com/second.jpg'
  ]);
  assert.equal(await page.evaluate(() => window.fallbackExecuted), undefined);
});

test('unresolved images produce visible explanations and a count, never empty references', async t => {
  const html = `<img alt="Missing"><img src="${emptySvg}" alt="Blank">
    <img src="javascript:alert(1)"><img src="blob:https://www.techspot.com/session-only">
    <img src="data:text/html,not-an-image"><form><img alt="Ignored form image"></form>
    <img src="blob:https://www.techspot.com/another" data-src="/portable.jpg">`;
  const result = await convert(await openPage(t, html));
  assert.equal(result.response.unresolvedImages, 5);
  assert.equal((result.markdown.match(/\[Image unavailable/g) || []).length, 5);
  assert.match(result.markdown, /temporary browser image has no portable URL/);
  assert.deepEqual(imageDestinations(result.markdown), ['https://www.techspot.com/portable.jpg']);
  assert.doesNotMatch(result.markdown, /\[img-[^\]]+\]:\s*$/m);
});

test('duplicate images retain each placement and alt text with one reference per URL', async t => {
  const result = await convert(await openPage(t,
    '<p><img src="/same.jpg" alt="First"></p><p><img data-src="https://www.techspot.com/same.jpg" alt="Second"></p><img src="/other.jpg" alt="First">'));
  assert.deepEqual(imageDestinations(result.markdown), [
    'https://www.techspot.com/same.jpg', 'https://www.techspot.com/same.jpg', 'https://www.techspot.com/other.jpg'
  ]);
  assert.equal(referenceCount(result.markdown), 2);
  assert.match(result.markdown, /!\[First\]\[img-first\]/);
  assert.match(result.markdown, /!\[Second\]\[img-first\]/);
  assert.match(result.markdown, /!\[First\]\[img-first-2\]/);
});

test('image-free text formatting and main-element selection are unchanged', async t => {
  const result = await convert(await openPage(t,
    '<nav>Excluded</nav><main><h1>Title</h1><p>Hello <strong>world</strong>.</p><p><a href="/next">Next</a></p><noscript>Unrelated fallback text</noscript></main>'));
  assert.equal(result.markdown, '# Title\n\n\nHello **world**.\n\n\n[Next](https://www.techspot.com/next)\n');
  assert.equal(result.response.unresolvedImages, 0);
});

test('the popup reports unresolved images from the converter response', async t => {
  const html = await fs.readFile(path.join(root, 'popup.html'), 'utf8');
  const script = await fs.readFile(path.join(root, 'popup.js'), 'utf8');
  const page = await openPage(t, html);
  await page.evaluate(() => {
    chrome.tabs = {
      query(_query, callback) { callback([{ id: 1 }]); },
      sendMessage(_id, _message, callback) { callback({ ok: true, unresolvedImages: 2 }); }
    };
  });
  await page.evaluate(script);
  await page.locator('#convert-btn').click();
  assert.equal(await page.locator('#status').textContent(), 'Markdown downloaded. 2 image(s) could not be resolved; see the file.');
});

test('the unpacked extension exports a real download through Chrome messaging', async t => {
  await fs.mkdir(path.join(root, 'test-results'), { recursive: true });
  const profile = await fs.mkdtemp(path.join(root, 'test-results/extension-profile-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  t.after(() => context.close());
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  const contexts = [];
  session.on('Runtime.executionContextCreated', event => contexts.push(event.context));
  await session.send('Runtime.enable');
  await routeFixture(page, techspotHtml);
  await page.goto(fixtureUrl);
  let extensionId;
  const deadline = Date.now() + 10000;
  while (!extensionId && Date.now() < deadline) {
    for (const executionContext of contexts.filter(item => !item.auxData?.isDefault)) {
      try {
        const result = await session.send('Runtime.evaluate', {
          contextId: executionContext.id,
          expression: 'typeof chrome !== "undefined" && chrome.runtime?.id', returnByValue: true
        });
        if (result.result.value) extensionId = result.result.value;
      } catch (error) {
        if (!error.message.includes('Cannot find context')) throw error;
      }
    }
    if (!extensionId) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(extensionId, 'The manifest must load the content scripts into the page');
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  const downloadPromise = page.waitForEvent('download');
  const response = await popup.evaluate(async url => {
    const tabs = await chrome.tabs.query({ url });
    return chrome.tabs.sendMessage(tabs[0].id, { type: 'convert-page-to-markdown' });
  }, fixtureUrl);
  assert.deepEqual(response, { ok: true, unresolvedImages: 0 });
  const download = await downloadPromise;
  const markdown = await fs.readFile(await download.path(), 'utf8');
  assert.deepEqual(imageDestinations(markdown), techspotExpected);
  assert.equal(download.suggestedFilename(), 'TechSpot image regression.md');
});
