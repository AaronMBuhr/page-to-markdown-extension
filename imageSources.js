// Loaded before contentScript.js in the extension's isolated world.
const PageMarkdownImages = (() => {
  const lazySourceAttributes = [
    'data-src', 'data-original', 'data-lazy-src', 'data-original-src',
    'data-lazy', 'data-url', 'data-flickity-lazyload'
  ];
  const lazySrcsetAttributes = [
    'data-srcset', 'data-lazy-srcset', 'data-original-srcset',
    'data-flickity-lazyload-srcset'
  ];
  // These formats are supported by Chromium. A successfully loaded currentSrc
  // also works for newer formats, without requiring an update to this list.
  const supportedSourceTypes = new Set([
    'image/avif', 'image/webp', 'image/jpeg', 'image/png', 'image/apng',
    'image/gif', 'image/svg+xml', 'image/bmp', 'image/x-icon',
    'image/vnd.microsoft.icon'
  ]);
  const transparentGif =
    'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const asciiWhitespace = /[\t\n\f\r ]/;

  function parseDescriptors(descriptors) {
    let width = null;
    let density = null;
    let height = null;
    for (const descriptor of descriptors) {
      const value = Number(descriptor.slice(0, -1));
      if (!Number.isFinite(value)) return null;
      if (/^\d+w$/.test(descriptor)) {
        if (value === 0 || width !== null || density !== null) return null;
        width = value;
      } else if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(descriptor)) {
        if (value < 0 || density !== null || width !== null || height !== null) return null;
        density = value;
      } else if (/^\d+h$/.test(descriptor)) {
        if (value === 0 || height !== null || density !== null) return null;
        height = value;
      } else {
        return null;
      }
    }
    if (height !== null && width === null) return null;
    return { width, density: density ?? 1 };
  }

  function parseSrcset(input) {
    const candidates = [];
    let position = 0;
    // Follow the HTML srcset tokenizer: commas can be part of a URL (including
    // a data URL). Splitting the attribute on commas corrupts those images.
    // https://html.spec.whatwg.org/multipage/images.html#parsing-a-srcset-attribute
    while (position < input.length) {
      while (position < input.length &&
             (asciiWhitespace.test(input[position]) || input[position] === ',')) {
        position++;
      }
      const start = position;
      while (position < input.length && !asciiWhitespace.test(input[position])) {
        position++;
      }
      let url = input.slice(start, position);
      if (!url) break;
      const descriptors = [];
      if (url.endsWith(',')) {
        url = url.replace(/,+$/, '');
      } else {
        let descriptor = '';
        let inParentheses = false;
        while (position < input.length) {
          const character = input[position++];
          if (character === ',' && !inParentheses) break;
          if (asciiWhitespace.test(character) && !inParentheses) {
            if (descriptor) descriptors.push(descriptor);
            descriptor = '';
          } else {
            descriptor += character;
            if (character === '(') inParentheses = true;
            if (character === ')') inParentheses = false;
          }
        }
        if (descriptor) descriptors.push(descriptor);
      }
      const dimensions = parseDescriptors(descriptors);
      if (url && dimensions) candidates.push({ url, ...dimensions });
    }
    return candidates;
  }

  function normalizeUrl(value, baseURI) {
    if (!value || !value.trim() || value.trim().startsWith('#')) return '';
    try {
      const url = new URL(value.trim(), baseURI);
      if (['http:', 'https:', 'file:'].includes(url.protocol)) return url.href;
      if (url.protocol === 'data:' && /^data:image\/[a-z0-9.+-]+[;,]/i.test(url.href)) {
        return url.href;
      }
      // blob: URLs belong to the current browser session, so they cannot be
      // preserved as durable references in a downloaded Markdown document.
      return '';
    } catch (error) {
      if (error instanceof TypeError) return '';
      throw error;
    }
  }

  function isPlaceholder(url) {
    if (/^data:image\/gif;base64,/i.test(url)) {
      return url.slice(url.indexOf(',') + 1) === transparentGif;
    }
    if (!/^data:image\/svg\+xml[;,]/i.test(url)) return false;
    try {
      const comma = url.indexOf(',');
      const header = url.slice(0, comma);
      const payload = url.slice(comma + 1);
      const markup = /;base64$/i.test(header) ? atob(payload) : decodeURIComponent(payload);
      const svg = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
      if (svg.localName !== 'svg' || svg.querySelector('parsererror')) return false;
      // Reject only demonstrably empty SVGs. Real SVG artwork, CSS, embedded
      // images, and even tiny icons must remain eligible for export.
      if (svg.hasAttribute('style')) return false;
      return Array.from(svg.children).every(child =>
        ['title', 'desc', 'metadata', 'defs'].includes(child.localName)
      );
    } catch (error) {
      if (error instanceof URIError || error.name === 'InvalidCharacterError') return false;
      throw error;
    }
  }

  function isTransparentPixel(image) {
    if (!image.complete || image.naturalWidth !== 1 || image.naturalHeight !== 1) return false;
    // A one-pixel image can be genuine artwork. Inspect alpha rather than
    // rejecting all tiny images or all embedded PNGs. Cross-origin images can
    // make the canvas unreadable; in that case keep the image as a candidate.
    const canvas = image.ownerDocument.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) return false;
    try {
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, 1, 1).data[3] === 0;
    } catch (error) {
      if (error.name === 'SecurityError' || error.name === 'InvalidStateError') return false;
      throw error;
    }
  }

  function createResolver(baseURI, view) {
    // URL normalization and SVG parsing are shared across duplicate image URLs.
    const urlCache = new Map();
    function usableUrl(value) {
      if (!urlCache.has(value)) {
        const normalized = normalizeUrl(value, baseURI);
        urlCache.set(value, normalized && !isPlaceholder(normalized) ? normalized : '');
      }
      return urlCache.get(value);
    }

    function srcsetUrls(element, attributes) {
      const urls = [];
      for (const attribute of attributes) {
        const candidates = parseSrcset(element.getAttribute(attribute) || '');
        // With no usable browser selection, preserve the largest declared
        // image. Width and density descriptors are ranked within their groups.
        candidates.sort((left, right) => {
          if (left.width !== null || right.width !== null) {
            return (right.width ?? 0) - (left.width ?? 0);
          }
          return right.density - left.density;
        });
        for (const candidate of candidates) {
          const url = usableUrl(candidate.url);
          if (url) urls.push(url);
        }
      }
      return urls;
    }

    function pictureUrls(image, attributes) {
      if (image.parentElement?.localName !== 'picture') return [];
      for (const sibling of image.parentElement.children) {
        if (sibling === image) break;
        if (sibling.localName !== 'source') continue;
        const media = sibling.getAttribute('media');
        if (media && !view.matchMedia(media).matches) continue;
        const type = (sibling.getAttribute('type') || '').split(';')[0].trim().toLowerCase();
        if (type && !supportedSourceTypes.has(type)) continue;
        const urls = srcsetUrls(sibling, attributes);
        // Source order is significant: later sources may be different crops.
        if (urls.length) return urls;
      }
      return [];
    }

    function hasLazyAttributes(image) {
      return [...lazySourceAttributes, ...lazySrcsetAttributes].some(attribute =>
        Boolean(image.getAttribute(attribute))
      ) || pictureUrls(image, lazySrcsetAttributes).length > 0;
    }

    function resolve(image) {
      const alt = image.getAttribute('alt') || '';
      const transparentSource = isTransparentPixel(image) ? normalizeUrl(image.currentSrc, baseURI) : '';
      const current = transparentSource ? '' : usableUrl(image.currentSrc);
      const src = usableUrl(image.getAttribute('src'));
      const lazyUrls = [
        ...pictureUrls(image, lazySrcsetAttributes),
        ...srcsetUrls(image, lazySrcsetAttributes)
      ];
      for (const attribute of lazySourceAttributes) {
        const url = usableUrl(image.getAttribute(attribute));
        if (url) lazyUrls.push(url);
      }
      const loaded = image.complete && image.naturalWidth > 0;
      const classes = image.classList;
      const loadedMarker = ['loaded', 'lazyloaded', 'b-loaded'].some(name => classes.contains(name)) ||
        image.getAttribute('data-ll-status') === 'loaded';
      const pendingMarker = ['lazyload', 'lazyloading', 'b-lazy'].some(name => classes.contains(name)) ||
        ['entered', 'loading'].includes(image.getAttribute('data-ll-status'));
      const displayWidth = Number(image.getAttribute('width')) || image.clientWidth;
      const smallPreview = loaded && image.naturalWidth <= 32 && displayWidth >= image.naturalWidth * 4;
      const pendingLazy = lazyUrls.length > 0 && !loadedMarker && (pendingMarker || smallPreview);

      // currentSrc is read from the ORIGINAL image. A detached clone can lose
      // its selected source, loading state, and responsive picture context.
      if (loaded && current && (!pendingLazy || lazyUrls.includes(current))) {
        return { src: current, alt };
      }
      const candidates = [
        ...lazyUrls,
        ...pictureUrls(image, ['srcset']),
        ...srcsetUrls(image, ['srcset']),
        src,
        current
      ];
      const selected = candidates.find(url => url && url !== transparentSource);
      if (selected) return { src: selected, alt };

      const temporary = [image.currentSrc, image.getAttribute('src')].some(value =>
        value?.trim().startsWith('blob:')
      );
      return {
        src: '', alt,
        reason: temporary ? 'temporary browser image has no portable URL' : 'no usable image source'
      };
    }

    return { resolve, hasLazyAttributes };
  }

  function precedingImage(noscript) {
    const sibling = noscript.previousElementSibling;
    if (!sibling) return null;
    if (sibling.localName === 'img') return sibling;
    const images = sibling.querySelectorAll('img');
    if (images.length === 1 && !sibling.textContent.trim()) return images[0];
    return null;
  }

  function prepare(root, clone) {
    const resolver = createResolver(root.baseURI, root.ownerDocument.defaultView);
    const sources = new WeakMap();
    const originalImages = Array.from(root.querySelectorAll('img'));
    const clonedImages = Array.from(clone.querySelectorAll('img'));
    const originalToClone = new Map();
    originalImages.forEach((image, index) => {
      sources.set(clonedImages[index], resolver.resolve(image));
      originalToClone.set(image, clonedImages[index]);
    });

    const originalFallbacks = root.querySelectorAll('noscript');
    const clonedFallbacks = clone.querySelectorAll('noscript');
    originalFallbacks.forEach((noscript, index) => {
      // Template contents stay inert: fallback scripts cannot run, and images
      // are not inserted into the live document just to discover their URLs.
      const template = document.createElement('template');
      template.innerHTML = noscript.querySelector('img') ? noscript.innerHTML : noscript.textContent;
      const fallbacks = Array.from(template.content.querySelectorAll('img'))
        .map(image => resolver.resolve(image));
      const previous = precedingImage(noscript);
      const previousClone = originalToClone.get(previous);
      const previousResult = sources.get(previousClone);
      if (previousResult && fallbacks.length === 1 && fallbacks[0].src) {
        if (!previousResult.src) {
          sources.set(previousClone, { ...fallbacks[0], alt: previousResult.alt || fallbacks[0].alt });
          sources.set(clonedFallbacks[index], []);
          return;
        }
        if (previousResult.src === fallbacks[0].src || resolver.hasLazyAttributes(previous)) {
          sources.set(clonedFallbacks[index], []);
          return;
        }
      }
      sources.set(clonedFallbacks[index], fallbacks);
    });
    return sources;
  }

  function markdownDestination(url) {
    // Angle brackets protect parentheses; entity escaping preserves literal
    // ampersands in signed URLs and strings such as "&copy;" in query parameters.
    const escaped = url.replace(/[\s<>\\]/gu, character => encodeURIComponent(character))
      .replace(/&/g, '&amp;');
    return '<' + escaped + '>';
  }

  return { prepare, markdownDestination };
})();
