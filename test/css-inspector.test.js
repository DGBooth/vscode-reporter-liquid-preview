// The HTML preview's CSS inspector (webview/css-inspector.js): which rules
// match an element and which of them win, and the card in the preview, on only
// with the inspectOnHover setting. jsdom has no layout and expands few
// shorthands, so what a declaration sets is given by hand where it matters.

const test = require('node:test');
const assert = require('node:assert');
const { JSDOM, VirtualConsole } = require('jsdom');

const inspector = require('../webview/css-inspector');
const { extension, stub, harnessReset, makePreview, makePanel } = require('./harness');

test.beforeEach(() => harnessReset());

test('specificity', () => {
    const cases = {
        '*': [0, 0, 0],
        'table td': [0, 0, 2],
        '#a .b > c:hover': [1, 2, 1],
        '.row[data-x="a,b#c"]::before': [0, 2, 1],
        ':where(#a, .b) p': [0, 0, 1],
        ':is(.a, #b) p:not(.c)': [1, 1, 1],
        'li:nth-child(2n + 1 of .x, #y)': [1, 1, 1],
        'li:nth-child(2n+1)': [0, 1, 1],
        '.a\\:b': [0, 1, 0]
    };
    for (const [selector, expected] of Object.entries(cases)) assert.deepStrictEqual(inspector.specificity(selector), expected, selector);
});

test('declarations are split only where one ends', () => {
    assert.deepStrictEqual(inspector.declarations('background: url("data:a;b"); color: red !important;'), [
        { name: 'background', value: 'url("data:a;b")', important: false },
        { name: 'color', value: 'red', important: true }
    ]);
});

test('a border Chromium takes apart is shown whole', () => {
    const shown = css => inspector.declarations(css).map(d => `${d.name}: ${d.value}`);
    assert.deepStrictEqual(shown('border-width: medium; border-style: none; border-color: currentcolor; border-image: none; color: red'), ['border: none', 'color: red']);
    assert.strictEqual(shown('border-width: 1px 0px; border-style: solid; border-color: red; border-image: none').length, 4, 'not when the sides differ');
});

const block = (shown, css, more = {}) => Object.assign({ shown, declarations: inspector.declarations(css), layer: Infinity, specificity: [0, 1, 0], order: 0 }, more);
const LONG = { border: ['top', 'right', 'bottom', 'left'].flatMap(s => ['width', 'style', 'color'].map(p => `border-${s}-${p}`)), 'border-right': ['width', 'style', 'color'].map(p => `border-right-${p}`) };
const longhandsOf = d => LONG[d.name] || [d.name];

test('part of a shorthand overridden is named', () => {
    const blocks = [block('.cell', 'border: 1px solid grey', { order: 0 }), block('.last', 'border-right: none', { order: 1 })];
    inspector.cascade(blocks, longhandsOf);
    assert.deepStrictEqual(blocks.map(b => b.shown), ['.last', '.cell'], 'strongest first');
    assert.strictEqual(inspector.summarize(blocks[1].declarations[0].lost), 'border-right');
    assert.deepStrictEqual(blocks[0].declarations[0].lost, []);
});

test('importance, the style attribute, layers, specificity, then order', () => {
    const winner = (...blocks) => {
        inspector.cascade(blocks, longhandsOf);
        return blocks.filter(b => b.declarations[0].lost.length === 0).map(b => b.shown).join();
    };
    const inline = { inline: true, specificity: [0, 0, 0] };
    assert.strictEqual(winner(block('a', 'color: red', { specificity: [1, 0, 0] }), block('b', 'color: red', inline)), 'b');
    assert.strictEqual(winner(block('a', 'color: red !important'), block('b', 'color: red', inline)), 'a');
    assert.strictEqual(winner(block('a', 'color: red', { specificity: [1, 0, 0], layer: 0 }), block('b', 'color: red')), 'b', 'no layer beats a layer');
    assert.strictEqual(winner(block('a', 'color: red !important', { layer: 0 }), block('b', 'color: red !important')), 'a', 'but not when important');
    assert.strictEqual(winner(block('a', 'color: red', { specificity: [0, 2, 0] }), block('b', 'color: red', { order: 1 })), 'a');
    assert.strictEqual(winner(block('a', 'color: red'), block('b', 'color: red', { order: 1 })), 'b');
});

// ---- in the preview ----

const TEMPLATE = '/w/report.liquid';
const PAGE = '<style>.row p { color: green } p { color: red; margin: 0 } .row { color: blue; visibility: hidden } @media print { p { color: black } } .row::after { content: "x" }</style>'
    + '<div class="row"><p id="one" style="padding: 1px">Hi</p></div>';

async function hoverPage() {
    stub.workspaceFiles.set(TEMPLATE, PAGE);
    const panel = makePanel();
    const preview = makePreview({ templateUri: TEMPLATE });
    await extension.refreshHtmlPanel(preview, panel);
    const dom = new JSDOM(panel.webview.html, {
        runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
        beforeParse(window) { window.matchMedia = text => ({ matches: !/print/.test(text) }); }
    });
    const { document } = dom.window;
    const hover = async el => {
        el.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
        await new Promise(resolve => dom.window.requestAnimationFrame(resolve));
        const host = document.getElementById('lp-inspect');
        const card = host && host.shadowRoot.querySelector('.card');
        return card && !card.hidden ? card : null;
    };
    return { dom, document, hover, preview, panel };
}

test('off by default: nothing is sent and nothing shows', async () => {
    const { dom, document, hover } = await hoverPage();
    try {
        assert.strictEqual(document.getElementById('lp-inspect-config'), null);
        assert.strictEqual(await hover(document.getElementById('one')), null);
    } finally { dom.window.close(); }
});

test('on, the card names the element and its rules, with what is overridden struck out', async () => {
    stub.settings.set('reporterLiquidPreview.inspectOnHover', true);
    const { dom, document, hover } = await hoverPage();
    try {
        const before = document.getElementById('lp-rendered-root').innerHTML;
        const card = await hover(document.getElementById('one'));
        assert.strictEqual(card.querySelector('.name').textContent, 'p#one');
        const rules = [...card.querySelectorAll('.rule')].map(r => r.textContent);
        assert.ok(rules[0].startsWith('style="…"'), rules[0]);
        assert.ok(rules[1].startsWith('.row p  <style>'), rules[1]);
        assert.ok(rules[2].startsWith('p  <style>'), rules[2]);
        assert.deepStrictEqual([...card.querySelectorAll('.lost')].map(n => n.textContent), ['color: red']);
        assert.ok(!card.textContent.includes('black'), 'print rules don\u2019t apply here');
        const inherited = rules.find(r => r.startsWith('inherited from div.row'));
        assert.ok(inherited && inherited.includes('visibility: hidden') && !inherited.includes('blue'), inherited);
        assert.strictEqual(document.getElementById('lp-rendered-root').innerHTML, before, 'the page isn\u2019t changed');

        const row = await hover(document.querySelector('.row'));
        assert.ok(row.textContent.includes('::after'));
        assert.strictEqual(await hover(document.querySelector('.lp-toolbar')), null, 'nothing over the toolbar');

        dom.window.__rlpPicker.setPicking(true);
        assert.strictEqual(await hover(document.getElementById('one')), null, 'Go to template has the pointer');
    } finally { dom.window.close(); }
});

test('turning the setting off and rendering again takes the inspector away', async () => {
    stub.settings.set('reporterLiquidPreview.inspectOnHover', true);
    const { dom, preview, panel } = await hoverPage();
    dom.window.close();
    assert.ok(panel.webview.html.includes('id="lp-inspect-config"'));
    stub.settings.set('reporterLiquidPreview.inspectOnHover', false);
    await extension.refreshHtmlPanel(preview, panel);
    assert.ok(!panel.messages[panel.messages.length - 1].chrome.includes('lp-inspect-config'));
});
