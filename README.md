## Page → Markdown (Image Refs)

Convert the current page into clean Markdown with reference-style image links collected at the bottom of the document.

### Features

- **One-click conversion**: Use the browser action popup to convert the current tab into Markdown.
- **Reference-style images**: Inlined images become reference-style links (e.g. `![alt][img-hero]`), with all image URLs listed at the bottom.
- **Content-focused extraction**: Tries to use the page’s `main` element when present, stripping scripts, styles, forms, and other noise.
- **Preserves structure**: Supports headings, paragraphs, links, lists, code blocks, horizontal rules, and tables.

### Installation (Developer mode)

- **Clone** this repository or download it as a ZIP and extract it.
- In your Chromium-based browser (e.g. Chrome, Edge):
  - Open `chrome://extensions/`.
  - Enable **Developer mode**.
  - Click **Load unpacked** and select this folder.

### Usage

- **Open** the page you want to convert.
- **Click** the “Page → Markdown” extension icon.
- In the popup, click **“Convert this page to Markdown”**.
- A `.md` file will be generated and downloaded (you may be prompted for the save location).

### How it works

- A **content script** scans the page (preferring `main`, falling back to `body`), removes non-content elements, and walks the DOM to generate Markdown.
- **Images** are collected into a list of reference IDs (e.g. `img-hero`, `img-diagram-2`) and appended as `[id]: URL` definitions at the end of the file.
- A small **popup script** sends a `convert-page-to-markdown` message to the active tab, triggering the conversion and download.

### Image extraction

The exporter resolves image sources on the live page before converting a detached copy to Markdown. It preserves a successfully loaded browser-selected image, including responsive crops and formats. Pending lazy images and small previews use their declared deferred sources. When the browser has not loaded an image, the exporter selects the largest usable candidate from the first matching, supported picture source or image source set, then falls back to a single source URL.

Supported markup includes:

- Ordinary `src`, native `loading="lazy"`, `srcset`, and `picture/source` elements.
- Deferred sources: `data-src`, `data-original`, `data-lazy-src`, `data-original-src`, `data-lazy`, `data-url`, and `data-flickity-lazyload`.
- Deferred source sets: `data-srcset`, `data-lazy-srcset`, `data-original-srcset`, and `data-flickity-lazyload-srcset`.
- Image fallbacks inside `noscript`, parsed without running scripts or inserting fallback images into the page. Adjacent fallbacks replace unresolved images or are suppressed when they duplicate an existing image placement.
- Relative URLs resolved against the page's base URL, and real embedded image data URLs.

Empty SVGs, a known transparent GIF, and loaded, readable transparent one-pixel images are treated as placeholders. Legitimate embedded images and small icons are retained. Responsive source-set parsing follows the [HTML tokenization rules](https://html.spec.whatwg.org/multipage/images.html#parsing-a-srcset-attribute), including URLs containing commas.

The extension does not scroll the page, activate site scripts, or probe candidate URLs. It cannot discover images that do not yet exist in the DOM, and it does not capture CSS backgrounds, canvas drawings, or images inside other frames. Temporary `blob:` URLs require a portable alternative. Unresolved images produce a visible explanation in the Markdown, a count at the end of the file, and a message in the popup. Resolved URLs may still require authentication or later expire; successful source extraction is not a guarantee of future network availability.

### Development and verification

The extension has no runtime package dependencies. Tests use Playwright for actual Chromium behavior and CommonMark to verify that exported image references parse correctly.

Requires Node.js 22 or newer:

```sh
npm ci
npx playwright install chromium
npm run check
npm test
```

Tests include a sanitized fixture containing all 20 article image placements and five footer icons from the supplied TechSpot capture, responsive image selection, lazy sources, placeholders, URL escaping, fallback deduplication, unresolved-image reporting, and a real download from the unpacked extension.

If the original TechSpot HTML and Markdown captures are present in the repository root, an additional test checks that non-image content remains unchanged and writes a corrected export to `test-results/techspot-corrected.md`. That optional test is skipped when the original captures are absent; the checked-in image regression fixture always runs.

After changing the extension, reload it on `chrome://extensions/` or `edge://extensions/`, then refresh the page being converted so the updated content scripts are loaded.


