// The HTML preview's CSS inspector: with the inspectOnHover setting on,
// pointing at part of the page in the Edit or PDF preview tab shows the
// element's name, the borders it is really drawn with, and the CSS rules that
// affect it, strongest first, with what another rule overrides struck out.
//
// The extension puts #lp-inspect-config in the toolbar while the setting is on
// (see buildHtmlPreviewChrome), so turning it on or off is an ordinary update.
// It holds the text of the linked stylesheets: they come from another origin
// than the webview's, so the page may use them but not read their rules.
//
// The browser doesn't say which rules matched an element, so the cascade is
// worked out here: importance, the style attribute, layers, specificity, order.
// Those parts are plain functions, exported under Node for
// test/css-inspector.test.js.
//
// It only looks: clicks and fields work as they always do, and the card and the
// outline are drawn over the page, in a shadow root, never by changing the
// element (an outline on it could hide the very border being looked for).

(function (root) {
    'use strict';

    // ---- selectors ----------------------------------------------------------

    // `text` cut at each top-level `separator`: not in quotes or brackets.
    function splitTop(text, separator) {
        const out = [];
        let depth = 0, quote = '', from = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (c === '\\') { i++; continue; }
            if (quote) { if (c === quote) quote = ''; continue; }
            if (c === '"' || c === "'") quote = c;
            else if (c === '(' || c === '[' || c === '{') depth++;
            else if (c === ')' || c === ']' || c === '}') depth--;
            else if (c === separator && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
        }
        out.push(text.slice(from));
        return out.map(part => part.trim()).filter(Boolean);
    }

    // Where the bracket opened at `start` closes.
    function closing(text, start) {
        let depth = 0, quote = '';
        for (let i = start; i < text.length; i++) {
            const c = text[i];
            if (c === '\\') { i++; continue; }
            if (quote) { if (c === quote) quote = ''; continue; }
            if (c === '"' || c === "'") quote = c;
            else if (c === '(' || c === '[') depth++;
            else if ((c === ')' || c === ']') && --depth === 0) return i;
        }
        return text.length;
    }

    const compare = (a, b) => {
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
        return 0;
    };
    const strongest = list => list.reduce((best, s) => (compare(s, best) > 0 ? s : best), [0, 0, 0]);

    const NAME = /^(?:\\.|[-\w\u0080-\uffff])+/;

    // [ids, classes, elements] of one selector (no top-level commas).
    function specificity(selector) {
        const total = [0, 0, 0];
        const add = s => s.forEach((n, i) => { total[i] += n; });
        let i = 0;
        const name = () => {
            const m = NAME.exec(selector.slice(i));
            if (m) i += m[0].length;
            return m ? m[0].toLowerCase() : '';
        };
        while (i < selector.length) {
            const c = selector[i];
            if (c === '#') { i++; name(); total[0]++; }
            else if (c === '.') { i++; name(); total[1]++; }
            else if (c === '[') { i = closing(selector, i) + 1; total[1]++; }
            else if (c === ':') {
                const element = selector[i + 1] === ':';
                i += element ? 2 : 1;
                const pseudo = name();
                let args = '';
                if (selector[i] === '(') {
                    const end = closing(selector, i);
                    args = selector.slice(i + 1, end);
                    i = end + 1;
                }
                if (element || /^(before|after|first-line|first-letter)$/.test(pseudo)) total[2]++;
                else if (pseudo === 'where') { /* counts for nothing */ }
                else if (/^(is|not|has|matches|-webkit-any)$/.test(pseudo)) add(strongest(splitTop(args, ',').map(specificity)));
                else {
                    total[1]++;
                    const of = /^nth-(last-)?child$/.test(pseudo) && /\sof\s+(.*)$/i.exec(args);
                    if (of) add(strongest(splitTop(of[1], ',').map(specificity)));
                }
            } else if (NAME.test(selector.slice(i))) { name(); total[2]++; }
            else i++;
        }
        return total;
    }

    const PSEUDO_ELEMENT = /::?(before|after|first-line|first-letter|marker)$/i;

    // The strongest of the rule's selectors that match `el`, as
    // { pseudo, specificity } for each of the element itself ('') and its
    // pseudo-elements that match.
    function matching(el, selectorText) {
        const found = new Map();
        for (const selector of splitTop(selectorText, ',')) {
            const m = PSEUDO_ELEMENT.exec(selector);
            let subject = m ? selector.slice(0, m.index) : selector;
            if (m && (!subject || /[\s>+~]$/.test(subject))) subject += '*';
            try { if (!el.matches(subject)) continue; } catch (err) { continue; }
            const pseudo = m ? '::' + m[1].toLowerCase() : '';
            const s = specificity(selector);
            if (!found.has(pseudo) || compare(s, found.get(pseudo)) > 0) found.set(pseudo, s);
        }
        return [...found].map(([pseudo, s]) => ({ pseudo, specificity: s }));
    }

    // A nested rule's selector, with & as the rule around it.
    function nested(selectorText, parent) {
        if (!parent) return selectorText;
        const around = `:is(${parent})`;
        return splitTop(selectorText, ',').map(s => (s.includes('&') ? s.replace(/&/g, around) : `${around} ${s}`)).join(', ');
    }

    // ---- reading the stylesheets --------------------------------------------

    // Every style rule in `sheets` ([{ source, rules }], in order) whose
    // conditions hold: { selector, style, source, conditions, layer, order }.
    // `unsure` marks one in a condition that can't be tested from here
    // (@container, @scope). `unread` collects what couldn't be read.
    function collectRules(sheets, { matchMedia, supports }, unread = []) {
        const out = [];
        const layers = [];
        const layerRank = name => {
            if (!layers.includes(name)) layers.push(name);
            return layers.indexOf(name);
        };
        let anonymous = 0;
        const visit = (rules, at) => {
            for (const rule of Array.from(rules || [])) {
                const kind = rule.constructor ? rule.constructor.name : '';
                const within = (more, condition) => Object.assign({}, at, more, condition ? { conditions: at.conditions.concat(condition) } : {});
                const layerIn = name => (at.layer ? at.layer + '.' : '') + (name || `(anonymous ${++anonymous})`);
                if (rule.type === 1) {
                    const selector = nested(rule.selectorText, at.parent);
                    const shown = at.shown ? rule.selectorText.replace(/&/g, at.shown) : rule.selectorText;
                    out.push({ selector, shown, style: rule.style, source: at.source, conditions: at.conditions, unsure: at.unsure, layer: at.layer ? layerRank(at.layer) : Infinity, order: out.length });
                    if (rule.cssRules && rule.cssRules.length) visit(rule.cssRules, within({ parent: selector, shown }));
                } else if (kind === 'CSSNestedDeclarations') {
                    if (at.parent) out.push({ selector: at.parent, shown: at.shown, style: rule.style, source: at.source, conditions: at.conditions, unsure: at.unsure, layer: at.layer ? layerRank(at.layer) : Infinity, order: out.length });
                } else if (rule.type === 4) {
                    const text = rule.media.mediaText;
                    if (!text || matchMedia(text)) visit(rule.cssRules, within({}, text && text !== 'all' ? `@media ${text}` : null));
                } else if (rule.type === 12) {
                    if (supports(rule.conditionText)) visit(rule.cssRules, within({}, `@supports ${rule.conditionText}`));
                } else if (rule.type === 3) {
                    const text = rule.media && rule.media.mediaText;
                    if (text && !matchMedia(text)) continue;
                    const layer = typeof rule.layerName === 'string' ? layerIn(rule.layerName) : at.layer;
                    if (layer) layerRank(layer);
                    let imported = null;
                    try { imported = rule.styleSheet && rule.styleSheet.cssRules; } catch (err) { /* from another origin */ }
                    if (imported) visit(imported, within({ layer, source: rule.href }));
                    else unread.push(`@import ${rule.href}`);
                } else if (kind === 'CSSLayerStatementRule') {
                    for (const name of Array.from(rule.nameList)) layerRank(layerIn(name));
                } else if (kind === 'CSSLayerBlockRule') {
                    const layer = layerIn(rule.name);
                    layerRank(layer);
                    visit(rule.cssRules, within({ layer }, `@layer ${rule.name || '(anonymous)'}`));
                } else if (kind === 'CSSContainerRule' || kind === 'CSSScopeRule') {
                    visit(rule.cssRules, within({ unsure: true }, `${/^[^{]*/.exec(rule.cssText)[0].trim()} (may not apply)`));
                }
            }
        };
        for (const { source, rules } of sheets) visit(rules, { source, conditions: [], layer: '', parent: '', shown: '', unsure: false });
        return out;
    }

    // ---- the cascade --------------------------------------------------------

    // A style's declarations as written, shorthands kept together:
    // [{ name, value, important }].
    function declarations(cssText) {
        return wholeBorder(splitTop(cssText || '', ';').map(text => {
            const colon = text.indexOf(':');
            const value = text.slice(colon + 1).trim();
            const important = /\s*!\s*important$/i.exec(value);
            return { name: text.slice(0, colon).trim(), value: important ? value.slice(0, important.index) : value, important: !!important };
        }).filter(d => d.name));
    }

    // Chromium gives "border: none" back as border-width, -style, -color and
    // -image. Put back together when it's the same on every side.
    function wholeBorder(list) {
        const parts = ['width', 'style', 'color', 'image'].map(part => list.find(d => d.name === 'border-' + part));
        const same = parts.every(d => d && d.important === parts[0].important && splitTop(d.value, ' ').length === 1);
        if (!same || parts[3].value !== 'none') return list;
        const [width, style, color] = parts.map(d => d.value);
        const border = { name: 'border', value: style === 'none' ? 'none' : `${width} ${style} ${color}`, important: parts[0].important };
        return list.flatMap(d => (d === parts[0] ? [border] : parts.includes(d) ? [] : [d]));
    }

    // Decide each longhand between `blocks` ({ declarations, inline, layer,
    // specificity, order }), strongest block first in the answer. Each
    // declaration gets `lost`: the longhands of it something else overrides.
    // `longhandsOf` says what a declaration sets.
    function cascade(blocks, longhandsOf) {
        const winners = new Map();
        for (const block of blocks) {
            for (const d of block.declarations) {
                d.longhands = longhandsOf(d);
                if (block.unsure) continue;
                // Important declarations take the layers the other way round.
                const layer = d.important ? -block.layer : block.layer;
                const rank = [d.important ? 1 : 0, block.inline ? 1 : 0, layer, ...block.specificity, block.order];
                for (const longhand of d.longhands) {
                    const best = winners.get(longhand);
                    if (!best || compare(rank, best.rank) >= 0) winners.set(longhand, { rank, declaration: d });
                }
            }
        }
        for (const block of blocks) {
            for (const d of block.declarations) d.lost = block.unsure ? [] : d.longhands.filter(l => winners.get(l).declaration !== d);
        }
        const strength = b => [b.inline ? 1 : 0, b.layer, ...b.specificity, b.order];
        blocks.sort((a, b) => compare(strength(b), strength(a)));
        return new Set(winners.keys());
    }

    // The longhands named together where they make up a side of the border:
    // border-right-width, -style and -color are "border-right".
    function summarize(longhands) {
        let list = longhands.filter(l => !/^border-image/.test(l));
        for (const side of ['top', 'right', 'bottom', 'left']) {
            const parts = ['width', 'style', 'color'].map(part => `border-${side}-${part}`);
            if (parts.every(part => list.includes(part))) list = list.filter(l => !parts.includes(l)).concat(`border-${side}`);
        }
        return list.length > 4 ? list.slice(0, 4).join(', ') + ` and ${list.length - 4} more` : list.join(', ');
    }

    const INHERITED = /^(color|font(-.+)?|line-height|letter-spacing|word-(spacing|break|wrap)|overflow-wrap|text-(align|align-last|indent|transform|shadow|justify)|white-space(-collapse)?|visibility|direction|list-style(-.+)?|border-(collapse|spacing)|border-.+-spacing|-webkit-border-.+-spacing|caption-side|empty-cells|hyphens|tab-size|orphans|widows)$/;

    // Everything that styles `el`: { own, pseudos: [{ name, blocks }],
    // inherited: [{ from, blocks }] }.
    function explain(el, rules, { longhandsOf, computed, inlineOf }) {
        const blocksFor = node => {
            const groups = new Map([['', inlineOf(node)]]);
            for (const rule of rules) {
                for (const { pseudo, specificity: s } of matching(node, rule.selector)) {
                    if (!groups.has(pseudo)) groups.set(pseudo, []);
                    const list = declarations(rule.style.cssText);
                    if (list.length) groups.get(pseudo).push(Object.assign({}, rule, { specificity: s, declarations: list }));
                }
            }
            return groups;
        };
        const groups = blocksFor(el);
        const own = groups.get('');
        const settled = cascade(own, longhandsOf);
        const pseudos = [];
        for (const [name, blocks] of groups) {
            if (!name || !blocks.length) continue;
            cascade(blocks, longhandsOf);
            pseudos.push({ name, blocks });
        }
        const inherited = [];
        for (let node = el.parentElement; node; node = node.parentElement) {
            const blocks = blocksFor(node).get('').filter(block => !block.unsure);
            const set = cascade(blocks, longhandsOf);
            const kept = [];
            for (const block of blocks) {
                // What reaches `el`: nothing nearer sets it, and it has the
                // same value there (the browser's own styles, such as a
                // heading's size, stop it without a rule to show for it).
                const list = block.declarations.filter(d => d.longhands.some(l => INHERITED.test(l) && !d.lost.includes(l) && !settled.has(l)
                    && computed(node, l) === computed(el, l)));
                if (list.length) kept.push(Object.assign({}, block, { declarations: list.map(d => Object.assign({}, d, { lost: [] })) }));
            }
            for (const longhand of set) settled.add(longhand);
            if (kept.length) inherited.push({ from: node, blocks: kept });
        }
        return { own, pseudos, inherited };
    }

    const api = { splitTop, specificity, matching, nested, collectRules, declarations, cascade, summarize, explain };
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
        return;
    }

    // ---- in the webview -----------------------------------------------------

    const document = root.document;
    const renderedRoot = () => document.getElementById('lp-rendered-root');

    let configNode = null;
    let config = null;
    function readConfig() {
        const node = document.getElementById('lp-inspect-config');
        if (node !== configNode) {
            configNode = node;
            try { config = node ? JSON.parse(node.textContent) : null; } catch (err) { config = null; }
        }
        return config;
    }

    // A linked stylesheet's rules, from its text.
    function parsedRules(sheet, unread) {
        const parsed = new root.CSSStyleSheet();
        parsed.replaceSync(sheet.css);
        // A sheet made this way leaves its imports out.
        if (/@import\b/i.test(sheet.css.replace(/\/\*[\s\S]*?\*\//g, ''))) unread.push(`@import in ${sheet.name}`);
        return parsed.cssRules;
    }

    function sheetsOf(doc, unread) {
        const linked = doc === document ? Array.from(document.querySelectorAll('link[data-lp-css]')) : [];
        const out = [];
        for (const owner of Array.from(doc.querySelectorAll('style, link'))) {
            const sheet = owner.sheet;
            if (!sheet) continue;
            const text = sheet.media && sheet.media.mediaText;
            if (sheet.disabled || (text && !doc.defaultView.matchMedia(text).matches)) continue;
            const given = config.sheets[linked.indexOf(owner)];
            let source;
            if (given) source = given.name;
            else if (owner.hasAttribute('data-rlp-injected')) source = owner.getAttribute('data-rlp-injected') || 'the preview';
            else if (owner.tagName === 'LINK') source = sheet.href;
            else source = doc !== document || (renderedRoot() && renderedRoot().contains(owner)) ? '<style>' : 'the preview';
            try {
                out.push({ source, rules: given && root.CSSStyleSheet.prototype.replaceSync ? parsedRules(given, unread) : sheet.cssRules });
            } catch (err) {
                // The template's own <link>, written for where the finished
                // document lives, doesn't load in the preview. It's no loss
                // when the preview links that file itself, as it does
                // universal.css and the css folder's.
                const href = owner.getAttribute('href') || source;
                const file = href.split(/[?#]/)[0].split('/').pop();
                if (!config.sheets.some(sheet => sheet.name === file)) unread.push(href);
            }
        }
        return out;
    }

    // The rules are read once per document: an update makes new pages, and
    // forgets the panel's own.
    let known = new WeakMap();
    function rulesOf(doc) {
        if (!known.has(doc)) {
            const win = doc.defaultView;
            const unread = [];
            const rules = collectRules(sheetsOf(doc, unread), {
                matchMedia: text => win.matchMedia(text).matches,
                supports: text => !root.CSS || root.CSS.supports(text)
            }, unread);
            known.set(doc, { rules, unread });
        }
        return known.get(doc);
    }

    const longhands = new Map();
    function longhandsOf(d) {
        const key = `${d.name}:${d.value}`;
        if (!longhands.has(key)) {
            const style = document.createElement('i').style;
            style.cssText = key;
            longhands.set(key, style.length ? Array.from(style) : [d.name]);
        }
        return longhands.get(key);
    }

    // The style attribute, apart from what the PDF preview's paging put in it
    // (data-rlp-paged, see selectpdf-pages.js).
    function inlineOf(el) {
        const all = declarations(el.style && el.style.cssText);
        if (!all.length || el.closest('[data-rlp-repeated-header]')) return [];
        const paged = (el.getAttribute('data-rlp-paged') || '').split(' ');
        const block = (selector, source, list) => ({ shown: selector, source, declarations: list, inline: true, layer: Infinity, specificity: [0, 0, 0], order: 0, conditions: [] });
        return [
            block('style="…"', 'the element', all.filter(d => !paged.includes(d.name))),
            block('page break', 'added by the PDF preview, not your CSS', all.filter(d => paged.includes(d.name)))
        ].filter(b => b.declarations.length);
    }

    // ---- the card ----

    const STYLES = `
        :host { all: initial; }
        .box { position: fixed; z-index: 9640; box-sizing: border-box; outline: 1px dashed #c2185b; pointer-events: none; }
        .card { position: fixed; z-index: 9650; box-sizing: border-box; width: max-content; max-width: min(440px, calc(100vw - 16px)); overflow: hidden; pointer-events: none;
            font: 11px/1.45 Consolas, Menlo, monospace; color: #d4d4d4; background: #1e1e1e; border: 1px solid #555; border-radius: 4px; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4); padding: 6px 9px; overflow-wrap: anywhere; }
        [hidden] { display: none; }
        .name { color: #4ec9b0; font-weight: bold; }
        .dim { color: #9a9a9a; }
        .rule { margin-top: 5px; padding-top: 4px; border-top: 1px solid #3a3a3a; }
        .selector { color: #d7ba7d; }
        .decl { padding-left: 12px; }
        .prop { color: #9cdcfe; }
        .lost { text-decoration: line-through; opacity: 0.6; }
        .part { color: #cca700; }`;

    let card = null;
    let box = null;
    function parts() {
        if (card) return;
        const host = document.createElement('div');
        host.id = 'lp-inspect';
        host.style.cssText = 'all: initial !important; pointer-events: none !important;';
        const shadow = host.attachShadow({ mode: 'open' });
        const style = document.createElement('style');
        style.textContent = STYLES;
        box = node('div', 'box');
        card = node('div', 'card');
        box.hidden = card.hidden = true;
        shadow.append(style, box, card);
        // Outside the body, so no rule for the body's children counts it.
        document.documentElement.appendChild(host);
    }

    function node(tag, className, ...children) {
        const out = document.createElement(tag);
        if (className) out.className = className;
        out.append(...children);
        return out;
    }

    function nameOf(el) {
        const classes = Array.from(el.classList).filter(c => c !== 'lp-pick-hover');
        return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + classes.map(c => '.' + c).join('');
    }

    // The borders as drawn: a border needs a style as well as a width.
    function borders(style) {
        const sides = ['top', 'right', 'bottom', 'left'].map(side => {
            const get = part => style.getPropertyValue(`border-${side}-${part}`);
            const none = /^(none|hidden|)$/.test(get('style')) || !parseFloat(get('width'));
            return [side, none ? 'none' : `${get('width')} ${get('style')} ${get('color')}`];
        });
        if (sides.every(([, value]) => value === sides[0][1])) return sides[0][1];
        return sides.map(([side, value]) => `${side} ${value}`).join('; ');
    }

    // HTML attributes that style the element without any CSS.
    const STYLING_ATTRIBUTES = ['align', 'valign', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'color', 'face', 'height', 'hidden', 'nowrap', 'rules', 'frame', 'size', 'width'];

    function blockNode(block, title = '') {
        const out = node('div', 'rule');
        if (title) out.append(node('div', 'dim', title));
        out.append(node('span', 'selector', block.shown), node('span', 'dim', `  ${block.source}`));
        for (const condition of block.conditions) out.append(node('div', 'dim', condition));
        for (const d of block.declarations) {
            const lost = d.lost.length === d.longhands.length;
            const line = node('div', 'decl', node('span', lost ? 'lost' : '', node('span', 'prop', d.name), `: ${d.value}${d.important ? ' !important' : ''}`));
            const some = !lost && summarize(d.lost);
            if (some) line.append(node('span', 'part', `  ${some} overridden`));
            out.append(line);
        }
        return out;
    }

    function describe(el) {
        const doc = el.ownerDocument;
        const win = doc.defaultView;
        const { rules, unread } = rulesOf(doc);
        const styles = new Map();
        const styleOf = n => {
            if (!styles.has(n)) styles.set(n, win.getComputedStyle(n));
            return styles.get(n);
        };
        const { own, pseudos, inherited } = explain(el, rules, { longhandsOf, inlineOf, computed: (n, prop) => styleOf(n).getPropertyValue(prop) });
        const style = styleOf(el);
        const rect = el.getBoundingClientRect();
        const round = n => Math.round(n * 10) / 10;
        const head = node('div', '',
            node('div', '', node('span', 'name', nameOf(el)), node('span', 'dim', `  ${round(rect.width)} × ${round(rect.height)}  display: ${style.display}`)),
            node('div', '', node('span', 'dim', 'borders drawn: '), borders(style)));
        const attributes = STYLING_ATTRIBUTES.filter(name => el.hasAttribute(name)).map(name => `${name}="${el.getAttribute(name)}"`);
        if (attributes.length) head.append(node('div', '', node('span', 'dim', 'attributes: '), attributes.join(' ')));
        if (unread.length) head.append(node('div', 'part', `Not included, can't be read: ${unread.join(', ')}`));
        if (el.closest('[data-rlp-repeated-header]')) head.append(node('div', 'part', 'A repeat of the table’s header row, which has its look copied: point at the first one for all its CSS.'));
        const sections = own.map(block => blockNode(block));
        if (!own.length) sections.push(node('div', 'rule dim', 'No CSS rule matches this element.'));
        for (const { name, blocks } of pseudos) blocks.forEach((block, i) => sections.push(blockNode(block, i ? '' : name)));
        for (const { from, blocks } of inherited) {
            const of = from === renderedRoot() ? 'the preview' : nameOf(from);
            blocks.forEach((block, i) => sections.push(blockNode(block, i ? '' : `inherited from ${of}`)));
        }
        return { head, sections };
    }

    function place(x, y) {
        const [width, height] = [root.innerWidth, root.innerHeight];
        const size = card.getBoundingClientRect();
        // Below the PDF preview's ruler when that's showing.
        const ruler = document.querySelector('.lp-ruler');
        const gap = ruler && !ruler.hidden ? 42 : 18;
        const right = x + 16 + size.width <= width - 8;
        card.style.left = Math.max(8, right ? x + 16 : x - 16 - size.width) + 'px';
        const top = y + gap + size.height <= height - 8 ? y + gap : Math.max(8, height - 8 - size.height);
        card.style.top = top + 'px';
    }

    let shown = null;
    function hide() {
        shown = null;
        if (card) card.hidden = box.hidden = true;
    }

    function show(found, x, y) {
        parts();
        const { el, area } = found;
        if (el !== shown) {
            const { head, sections } = describe(el);
            card.replaceChildren(head, ...sections);
            card.hidden = false;
            shown = el;
            // The card can't be scrolled, so what doesn't fit goes, weakest
            // first, and the card says so.
            const limit = root.innerHeight - 16;
            let left = 0;
            const more = node('div', 'rule dim');
            while (sections.length > 1 && card.getBoundingClientRect().height > limit) {
                sections.pop().remove();
                more.textContent = `${++left} more, weaker or inherited, not shown: make the panel taller to see ${left === 1 ? 'it' : 'them'}`;
                card.append(more);
            }
        }
        place(x, y);
        // On a sheet, only the part of the element that page shows.
        const left = Math.max(area.left, found.rect.left), top = Math.max(area.top, found.rect.top);
        const right = Math.min(area.right, found.rect.right), bottom = Math.min(area.bottom, found.rect.bottom);
        box.hidden = right <= left || bottom <= top;
        Object.assign(box.style, { left: left + 'px', top: top + 'px', width: right - left + 'px', height: bottom - top + 'px' });
    }

    // The element under the pointer and where it is on the panel.
    function elementAt(target, x, y) {
        const page = renderedRoot();
        if (page && target !== page && page.contains(target)) {
            return { el: target, rect: target.getBoundingClientRect(), area: { left: 0, top: 0, right: root.innerWidth, bottom: root.innerHeight } };
        }
        const sheet = target && target.closest ? target.closest('.lp-sheet') : null;
        const at = sheet && root.__rlpPicker.pointOnSheet(sheet, x, y);
        if (!at || !at.el) return null;
        // What the paging added to fill a page out isn't the document's.
        const spacer = at.el.closest('[data-rlp-spacer], [data-rlp-spacer-group]');
        const el = spacer ? spacer.parentElement : at.el;
        const r = el.getBoundingClientRect();
        const rect = { left: at.left + r.left * at.scale, top: at.top + r.top * at.scale, right: at.left + r.right * at.scale, bottom: at.top + r.bottom * at.scale };
        return { el, rect, area: at.area };
    }

    const busy = () => root.__rlpPicker.isPicking() || document.body.classList.contains('lp-building');

    // Once a frame at most, however fast the pointer moves.
    let pending = null;
    document.addEventListener('mousemove', event => {
        if (!pending && !document.getElementById('lp-inspect-config')) return;
        const first = !pending;
        pending = { target: event.target, x: event.clientX, y: event.clientY };
        if (first) root.requestAnimationFrame(() => {
            const at = pending;
            pending = null;
            if (!at || !readConfig() || busy()) return hide();
            const found = elementAt(at.target, at.x, at.y);
            if (found) show(found, at.x, at.y); else hide();
        });
    }, true);
    document.documentElement.addEventListener('mouseleave', () => { pending = pending && { target: null }; hide(); });
    for (const type of ['scroll', 'click', 'change']) document.addEventListener(type, hide, true);
    root.addEventListener('message', event => {
        if (!event.data || (event.data.type !== 'update' && event.data.type !== 'css')) return;
        known = new WeakMap();
        hide();
    });
})(typeof window === 'object' ? window : this);
