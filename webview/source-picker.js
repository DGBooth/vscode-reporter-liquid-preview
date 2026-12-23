// The HTML preview's "Go to template" picker, like the element picker in a
// browser's developer tools: press the toolbar's button, point at part of the
// page in the Edit or PDF preview tab, and click to go to the template line that
// made it. The extension marks each element of the page it sends with that
// line (data-rlp-at="line:col", see annotateSources in engine.js) while the
// picker is on (the setPicking action: the marks are only sent then, so
// turning it on renders the page once more); this finds the mark on what's
// pointed at, or the nearest one around it, and asks the extension to open
// the template there (the revealTemplate action).
//
// While picking, a click goes to the template and nowhere else: it doesn't
// tick a field, follow a link or pick a part for the test builder. One pick
// ends it, as in the developer tools; so does Escape, or the button again.
//
// The PDF preview's pages are frames, each a copy of the document scaled onto
// its sheet, which take no pointer events of their own (the ruler measures
// over them). So the point on the panel is turned into a point in the page's
// frame, and the frame asked what's there.

(function (root) {
    'use strict';

    const MARK = 'data-rlp-at';
    const HOVER = 'lp-pick-hover';
    // In each page's frame: the outline (the Edit tab's is in the preview's
    // own styles).
    const FRAME_STYLES = `.${HOVER} { outline: 2px solid #0078d4 !important; outline-offset: -1px !important; background-color: rgba(0, 120, 212, 0.08) !important; }`;

    let picking = false;
    let hovered = null;

    const button = () => document.querySelector('[data-lp-local="pick-source"]');
    const renderedRoot = () => document.getElementById('lp-rendered-root');

    function tip() {
        let node = document.getElementById('lp-pick-tip');
        if (!node) {
            node = document.createElement('div');
            node.id = 'lp-pick-tip';
            node.className = 'lp-pick-tip';
            node.hidden = true;
            document.body.appendChild(node);
        }
        return node;
    }

    // The marked element at or around `node`, within what can be picked from.
    function markedAround(node, within) {
        const el = node && node.nodeType === 1 ? node : node && node.parentElement;
        const found = el && el.closest ? el.closest(`[${MARK}]`) : null;
        return found && (!within || within.contains(found)) ? found : null;
    }

    function positionOf(el) {
        const m = /^(\d+):(\d+)$/.exec(el.getAttribute(MARK) || '');
        return m ? { line: Number(m[1]), col: Number(m[2]) } : null;
    }

    // What the tip says: the element as the developer tools name it, and the line.
    function describe(el) {
        const position = positionOf(el);
        const name = el.tagName.toLowerCase() + (el.classList && el.classList[0] && el.classList[0] !== HOVER ? '.' + el.classList[0] : '');
        const file = (button() && button().getAttribute('data-template')) || 'line';
        return position ? `${name} \u00b7 ${file}:${position.line}` : name;
    }

    function setHovered(el, x, y) {
        if (hovered && hovered !== el) hovered.classList.remove(HOVER);
        hovered = el;
        const node = tip();
        if (!el) { node.hidden = true; return; }
        el.classList.add(HOVER);
        node.textContent = describe(el);
        node.hidden = false;
        node.style.left = Math.min(x + 14, (root.innerWidth || 800) - 260) + 'px';
        node.style.top = (y + 16) + 'px';
    }

    function setPicking(on) {
        const changed = picking !== !!on;
        picking = !!on;
        const api = root.__rlpVsCodeApi;
        if (changed && api) api.postMessage({ type: 'action', action: 'setPicking', on: picking });
        document.body.classList.toggle('lp-picking', picking);
        const b = button();
        if (b) b.setAttribute('aria-pressed', String(picking));
        if (!picking) setHovered(null);
    }

    function go(el) {
        const position = el && positionOf(el);
        const api = root.__rlpVsCodeApi;
        setPicking(false);
        if (position && api) api.postMessage({ type: 'action', action: 'revealTemplate', line: position.line, col: position.col });
    }

    // While picking, nothing on the page reacts to the pointer but this.
    function swallow(event) {
        event.preventDefault();
        event.stopPropagation();
        if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    }

    // ---- what's under the pointer ----

    // The marked element under the pointer, on the Edit tab's page or on one
    // of the PDF preview's pages; null over anything else. `inPage` says
    // whether the pointer is over a page at all, marked or not.
    function pickAt(event) {
        const target = event.target;
        const rootNode = renderedRoot();
        if (rootNode && rootNode.contains(target)) return { inPage: true, el: markedAround(target, rootNode) };
        const sheet = target && target.closest ? target.closest('.lp-sheet') : null;
        if (!sheet) return { inPage: false, el: null };
        return { inPage: true, el: pageElementAt(sheet, event.clientX, event.clientY) };
    }

    function pageElementAt(sheet, x, y) {
        const at = pointOnSheet(sheet, x, y);
        if (!at) return null;
        withFrameStyles(at.doc);
        return at.el ? markedAround(at.el, at.doc.documentElement) : null;
    }

    // On a sheet: the point in its page's frame, inside the part of the page
    // the sheet shows (the frame runs on under the margins, cut off). `el` is
    // what's there; `left`, `top` and `scale` turn the frame's own positions
    // back into the panel's, and `area` is the part shown. The CSS inspector
    // (css-inspector.js) looks through this too.
    function pointOnSheet(sheet, x, y) {
        const area = sheet.querySelector('.lp-sheet-content');
        const frame = area && area.querySelector('iframe');
        if (!frame || !frame.offsetWidth) return null;
        const shown = area.getBoundingClientRect();
        if (x < shown.left || x >= shown.right || y < shown.top || y >= shown.bottom) return null;
        let doc;
        try { doc = frame.contentDocument; } catch (err) { return null; }
        if (!doc || !doc.documentElement || typeof doc.elementFromPoint !== 'function') return null;
        const rect = frame.getBoundingClientRect();
        const scale = rect.width / frame.offsetWidth;
        const el = doc.elementFromPoint((x - rect.left) / scale, (y - rect.top) / scale);
        return { doc, el, left: rect.left, top: rect.top, scale, area: shown };
    }

    function withFrameStyles(doc) {
        if (doc.querySelector('style[data-rlp-pick]')) return;
        const style = doc.createElement('style');
        style.setAttribute('data-rlp-pick', '');
        style.textContent = FRAME_STYLES;
        (doc.head || doc.documentElement).appendChild(style);
    }

    document.addEventListener('mousemove', event => {
        if (!picking) return;
        setHovered(pickAt(event).el, event.clientX, event.clientY);
    }, true);

    for (const type of ['mousedown', 'mouseup', 'click', 'dblclick']) {
        document.addEventListener(type, event => {
            if (type === 'click' && event.target && event.target.closest && event.target.closest('[data-lp-local="pick-source"]')) {
                swallow(event);
                setPicking(!picking);
                return;
            }
            if (!picking) return;
            const { inPage, el } = pickAt(event);
            if (!inPage) {
                // Outside the page (the toolbar, the problems pane): stop picking.
                if (type === 'click') setPicking(false);
                return;
            }
            swallow(event);
            if (type === 'click') go(el);
        }, true);
    }

    document.addEventListener('keydown', event => {
        if (picking && event.key === 'Escape') { swallow(event); setPicking(false); }
    }, true);

    // Going to the HTML source tab, or opening the test builder, ends it.
    document.addEventListener('change', event => {
        const input = event.target;
        if (input && input.name === 'lp-view' && input.id === 'lp-show-source' && input.checked) setPicking(false);
    });
    document.addEventListener('click', event => {
        if (event.target && event.target.closest && event.target.closest('[data-lp-local="build-test"]')) setPicking(false);
    });

    // A new render replaces the toolbar and the page: show the button's state
    // on the new one, and forget the element that was outlined.
    root.addEventListener('message', event => {
        const msg = event.data;
        if (!msg || msg.type !== 'update') return;
        hovered = null;
        tip().hidden = true;
        const b = button();
        if (b) b.setAttribute('aria-pressed', String(picking));
    });

    root.__rlpPicker = { setPicking, isPicking: () => picking, pointOnSheet };
})(this);
