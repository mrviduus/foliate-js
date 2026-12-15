const pdfjsPath = path => new URL(`vendor/pdfjs/${path}`, import.meta.url).toString()

import './vendor/pdfjs/pdf.mjs'
const pdfjsLib = globalThis.pdfjsLib

const fetchText = async url => await (await fetch(url)).text()

// Nothing is fetched or resolved at import time: a host that bundles this module (no module URL,
// no network under its CSP) passes its own CSS and getDocument params to `makePDF` instead.
// https://raw.githubusercontent.com/mozilla/pdf.js/refs/tags/v5.5.207/web/text_layer_builder.css
// https://raw.githubusercontent.com/mozilla/pdf.js/refs/tags/v5.5.207/web/annotation_layer_builder.css
let defaultCSS
const getDefaultCSS = () => defaultCSS ??= Promise.all(
    ['text_layer_builder.css', 'annotation_layer_builder.css'].map(f => fetchText(pdfjsPath(f))))
    .then(css => css.join('\n'))
const defaultParams = () => ({
    cMapUrl: pdfjsPath('cmaps/'),
    standardFontDataUrl: pdfjsPath('standard_fonts/'),
})

// the latest render of each page document: fixed layout calls `render` again on every
// resize, so each call builds its own layers and only the latest one puts them in
const latestRender = new WeakMap()
// the render in progress of each page document: pdf.js's worker answers one call at a time, so a render nobody
// waits for any more (its frame left the document: a page turned away; or a newer render of the same page)
// is cancelled when another starts, instead of holding up the page wanted now
const rendering = new Map()

// the most pixels one page's canvas holds (2^23, about 32 MB): above, the page is drawn smaller and stretched
export const MAX_CANVAS_PIXELS = 2 ** 23

const render = async (page, doc, zoom, answer) => {
    const token = {}
    latestRender.set(doc, token)
    const stale = () => latestRender.get(doc) !== token
    const scale = zoom * devicePixelRatio
    doc.documentElement.style.transform = `scale(${1 / devicePixelRatio})`
    doc.documentElement.style.transformOrigin = 'top left'
    doc.documentElement.style.setProperty('--scale-factor', scale)
    const full = page.getViewport({ scale })
    // a zoomed page is drawn at most MAX_CANVAS_PIXELS and stretched (as pdf.js' viewer does): one canvas of a large
    // page at 3x on a phone is over 200 MB, and an allocation that fails stops the book
    const cap = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / (full.width * full.height)))
    const viewport = cap < 1 ? page.getViewport({ scale: scale * cap }) : full

    // the canvas must be in the `PDFDocument`'s `ownerDocument`
    // (`globalThis.document` by default); that's where the fonts are loaded
    const canvas = document.createElement('canvas')
    canvas.height = viewport.height
    canvas.width = viewport.width
    if (cap < 1) Object.assign(canvas.style, { width: `${full.width}px`, height: `${full.height}px` })
    const canvasContext = canvas.getContext('2d')
    for (const [d, task] of rendering) if (d === doc || !d.defaultView) {
        rendering.delete(d)
        task.cancel?.()
    }
    const task = page.render({ canvasContext, viewport })
    rendering.set(doc, task)
    try {
        await answer(task.promise)
    } finally {
        if (rendering.get(doc) === task) rendering.delete(doc)
    }
    if (stale()) return
    doc.querySelector('#canvas').replaceChildren(doc.adoptNode(canvas))

    const container = doc.createElement('div')
    container.className = 'textLayer'
    const textLayer = new pdfjsLib.TextLayer({
        textContentSource: await page.streamTextContent(),
        container, viewport,
    })
    await answer(textLayer.render())

    // hide "offscreen" canvases appended to docuemnt when rendering text layer
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/pdf_viewer.css#L51-L58
    for (const canvas of document.querySelectorAll('.hiddenCanvasElement'))
        Object.assign(canvas.style, {
            position: 'absolute',
            top: '0',
            left: '0',
            width: '0',
            height: '0',
            display: 'none',
        })

    // fix text selection
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/text_layer_builder.js#L105-L107
    const endOfContent = document.createElement('div')
    endOfContent.className = 'endOfContent'
    container.append(endOfContent)
    // TODO: this only works in Firefox; see https://github.com/mozilla/pdf.js/pull/17923
    container.onpointerdown = () => container.classList.add('selecting')
    container.onpointerup = () => container.classList.remove('selecting')

    const div = doc.createElement('div')
    div.className = 'annotationLayer'
    // pdf.js's IPDFLinkService: a Named action, a SetOCGState, an attachment, a JavaScript or a
    // ResetForm link calls `getAnchorUrl`; without it the layer throws and the page loses all its links
    const linkService = {
        pagesCount: 0,
        page: 0,
        rotation: 0,
        isInPresentationMode: false,
        externalLinkEnabled: true,
        goToDestination: () => {},
        goToPage: () => {},
        goToXY: () => {},
        getDestinationHash: dest => JSON.stringify(dest),
        getAnchorUrl: () => '#',
        addLinkAttributes: (link, url) => link.href = url,
        setHash: () => {},
        executeNamedAction: () => {},
        executeSetOCGState: () => {},
    }
    await new pdfjsLib.AnnotationLayer({ page, viewport, div, linkService })
        .render({ annotations: await answer(page.getAnnotations()) })
    if (stale()) return
    doc.querySelector('.textLayer').replaceWith(container)
    doc.querySelector('.annotationLayer').replaceWith(div)
}

const renderPage = async (page, getImageBlob, css, answer) => {
    const viewport = page.getViewport({ scale: 1 })
    if (getImageBlob) {
        const canvas = document.createElement('canvas')
        canvas.height = viewport.height
        canvas.width = viewport.width
        const canvasContext = canvas.getContext('2d')
        await answer(page.render({ canvasContext, viewport }).promise)
        return new Promise(resolve => canvas.toBlob(resolve))
    }
    const src = URL.createObjectURL(new Blob([`
        <!DOCTYPE html>
        <html lang="en">
        <meta charset="utf-8">
        <meta name="viewport" content="width=${viewport.width}, height=${viewport.height}">
        <style>
        html, body {
            margin: 0;
            padding: 0;
        }
        /*
        https://github.com/mozilla/pdf.js/commit/bd05b255fabfc313b194bfe9a17ccded4d90fb5a
        */
        :root {
          --user-unit: 1;
          --total-scale-factor: calc(var(--scale-factor) * var(--user-unit));
          --scale-round-x: 1px;
          --scale-round-y: 1px;
        }
        ${css}
        </style>
        <div id="canvas"></div>
        <div class="textLayer"></div>
        <div class="annotationLayer"></div>
    `], { type: 'text/html' }))
    const onZoom = ({ doc, scale }) => render(page, doc, scale, answer)
    return { src, onZoom }
}

const KEEP_PAGES = 4

const makeTOCItem = item => ({
    label: item.title,
    href: JSON.stringify(item.dest),
    subitems: item.items.length ? item.items.map(makeTOCItem) : null,
})

/**
 * `file`: a `File` (read in ranges) or the bytes (`Uint8Array`, `ArrayBuffer`), transferred to pdf.js's worker.
 * `options.css`: the text and annotation layer CSS (default: fetched from `vendor/pdfjs/`).
 * `options.params`: getDocument params (default: cMaps and standard fonts from `vendor/pdfjs/`).
 * `options.worker`: a function that makes a Web Worker running pdf.worker (the host's own, e.g. from a `blob:`
 * URL), one per document, terminated with it. Otherwise the worker is `GlobalWorkerOptions.workerSrc`, unless
 * the host set one up on `globalThis.pdfjsWorker` (pdf.js then runs it on the main thread).
 * `options.silence` (ms, 0 = none): a watchdog on the worker, not a timer per call (pdf.js's worker answers one call
 * at a time, so a call's wait in the queue is no sign of trouble). While calls are outstanding, a worker that says
 * nothing at all for that long (no answer, no message of any kind) is terminated; every call in flight and every
 * later one reject. Anything it says resets the watchdog: a busy worker that keeps answering is kept, a decompression
 * bomb (one decode, no word) is not. `options.onFail(error)`: called once when the worker is terminated (a book
 * already on screen stops answering; the host should say so). Without `options.worker` only the answers reset the
 * watchdog, and a call only rejects: there is no worker of ours to terminate.
 * Eval stays off (`isEvalSupported: false`, not overridable).
 */
export const makePDF = async (file, { css, params, worker: makeWorker, silence = 0, onFail } = {}) => {
    if (!makeWorker && !pdfjsLib.GlobalWorkerOptions.workerSrc && !globalThis.pdfjsWorker)
        pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsPath('pdf.worker.mjs')
    css ??= await getDefaultCSS()
    // bytes the host already holds (a `Uint8Array` or `ArrayBuffer`) go to pdf.js as `data`: transferred to
    // its worker, never copied (the host's buffer is detached); a `File` is read in ranges as before
    let source
    if (typeof file?.slice === 'function' && typeof file.arrayBuffer === 'function') {
        const transport = new pdfjsLib.PDFDataRangeTransport(file.size, [])
        transport.requestDataRange = (begin, end) => {
            file.slice(begin, end).arrayBuffer().then(chunk => {
                transport.onDataRange(begin, chunk)
            })
        }
        source = { range: transport }
    } else source = { data: file instanceof ArrayBuffer ? new Uint8Array(file) : file }
    const webWorker = makeWorker?.()
    const worker = webWorker && new pdfjsLib.PDFWorker({ port: webWorker })
    // `dead`: the worker was terminated; nothing it was asked answers any more
    let dead = null
    const pending = new Set()
    let watchdog = null
    const terminate = () => {
        worker?.destroy()
        webWorker?.terminate()
    }
    const kill = error => {
        if (dead) return
        dead = error
        clearTimeout(watchdog)
        terminate()
        for (const reject of pending) reject(error)
        pending.clear()
        onFail?.(error)
    }
    /** The worker said something (or a call settled): the watchdog starts again, if any call is still outstanding. */
    const heard = () => {
        clearTimeout(watchdog)
        watchdog = silence && pending.size && !dead
            ? setTimeout(() => kill(new Error('this PDF took too long to read')), silence) : null
    }
    webWorker?.addEventListener('message', heard)
    /** `promise` (an answer from the worker), or a rejection: the worker is dead, or went silent */
    const answer = promise => dead ? Promise.reject(dead) : new Promise((resolve, reject) => {
        pending.add(reject)
        // a call sent is no word from the worker: only the first outstanding call starts the watchdog
        if (pending.size === 1) heard()
        promise.then(resolve, reject).finally(() => {
            pending.delete(reject)
            heard()
        })
    })
    // a worker that cannot start (refused, a script error) fails the load at once, not at the watchdog; one that dies
    // later (an uncaught error, a message it cannot read) is the book stopped, at once
    let loaded = false
    const failed = () => kill(new Error(loaded ? 'the PDF reader stopped' : 'the PDF reader could not start'))
    webWorker?.addEventListener('error', failed)
    webWorker?.addEventListener('messageerror', failed)
    const task = pdfjsLib.getDocument({
        ...source,
        ...(params ?? defaultParams()),
        worker,
        isEvalSupported: false,
        // TextStack #1585: an image over 80 M px is skipped (not drawn), not decoded: about an A3 page scanned at
        // 600 dpi (7016×9921, 69.6 M px) with headroom. A skip, not a stop: the page draws without it.
        maxImageSize: 80_000_000,
    })
    // the document and its worker go; a worker that does not answer the destroy is terminated anyway
    const close = () => answer(task.destroy()).catch(() => {}).finally(terminate)
    // a load that fails before the book is made destroys its own loading task and worker
    const orDestroy = promise => answer(promise).catch(e => {
        close()
        throw e
    })
    const pdf = await orDestroy(task.promise)
    loaded = true

    const book = { rendition: { layout: 'pre-paginated' } }

    const { metadata, info } = await orDestroy(pdf.getMetadata()) ?? {}
    // TODO: for better results, parse `metadata.getRaw()`
    book.metadata = {
        title: metadata?.get('dc:title') ?? info?.Title,
        author: metadata?.get('dc:creator') ?? info?.Author,
        contributor: metadata?.get('dc:contributor'),
        description: metadata?.get('dc:description') ?? info?.Subject,
        language: metadata?.get('dc:language'),
        publisher: metadata?.get('dc:publisher'),
        subject: metadata?.get('dc:subject'),
        identifier: metadata?.get('dc:identifier'),
        source: metadata?.get('dc:source'),
        rights: metadata?.get('dc:rights'),
    }

    // the outline is read when asked for, not before the book is made: a huge one would hold up the
    // first page; `getTOC()` sets `book.toc` (and resolves with it), then `view.updateTOC()` uses it
    let toc
    book.getTOC = () => toc ??= answer(pdf.getOutline()).then(outline => book.toc = outline?.map(makeTOCItem) ?? [])

    // the last `KEEP_PAGES` loaded pages, least recently loaded first; an older one gives back pdf.js's
    // resources for it (`cleanup()` waits for a render in progress), fetched again when visited.
    // Each load hands out a `blob:` document of its own, revoked once its frame has loaded it (the first
    // `onZoom` on it), never by the eviction: a jump of `KEEP_PAGES` pages while a frame still loads
    // would revoke its URL first. One whose frame never loads (replaced before) goes at `destroy`.
    const cache = new Map()
    const unloaded = new Set()
    book.sections = Array.from({ length: pdf.numPages }).map((_, i) => ({
        id: i,
        load: () => {
            const cached = cache.get(i)
            cache.delete(i)
            const entry = cached ?? answer(pdf.getPage(i + 1))
            cache.set(i, entry)
            entry.catch(() => cache.get(i) === entry && cache.delete(i))
            for (const [j, old] of cache) {
                if (cache.size <= KEEP_PAGES) break
                cache.delete(j)
                old.then(page => page.cleanup(), () => {})
            }
            return entry.then(async page => {
                const { src, onZoom } = await renderPage(page, false, css, answer)
                unloaded.add(src)
                return { src, onZoom: zoom => {
                    if (unloaded.delete(src)) URL.revokeObjectURL(src)
                    // a cancelled render (no longer wanted) is no error. Any other failure is the book stopped
                    // (reported once, by `onFail`), never a blank page nobody hears of: pdf.js draws past what it
                    // can ignore (stopAtErrors off), so a page that still fails is one the worker could not do
                    // (out of memory: pdf.js answers its text with "Array buffer allocation failed")
                    return onZoom(zoom).catch(e => {
                        if (e?.name !== 'RenderingCancelledException')
                            kill(new Error(`this page could not be drawn: ${e?.message ?? e}`))
                    })
                } }
            })
        },
        size: 1000,
    }))
    book.isExternal = uri => /^\w+:/i.test(uri)
    book.resolveHref = async href => {
        const parsed = JSON.parse(href)
        const dest = typeof parsed === 'string'
            ? await answer(pdf.getDestination(parsed)) : parsed
        if (dest?.[0] == null) return null
        const index = await answer(pdf.getPageIndex(dest[0]))
        return { index }
    }
    book.splitTOCHref = async href => {
        const parsed = JSON.parse(href)
        const dest = typeof parsed === 'string'
            ? await answer(pdf.getDestination(parsed)) : parsed
        if (dest?.[0] == null) return null
        const index = await answer(pdf.getPageIndex(dest[0]))
        return [index, null]
    }
    book.getTOCFragment = doc => doc.documentElement
    book.getCover = async () => renderPage(await answer(pdf.getPage(1)), true, null, answer)
    book.destroy = () => {
        for (const src of unloaded) URL.revokeObjectURL(src)
        unloaded.clear()
        cache.clear()
        return close()
    }
    return book
}
