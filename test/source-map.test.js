// "Go to template": the HTML preview marks each element of the page with the
// template line that made it (engine.js, annotateSources), and the picker
// (webview/source-picker.js) takes a reader from a click on the page to that
// line. The render itself must be untouched by the mapping: a template sees
// its own output when it captures it, and a test the same page as before.

const test = require('node:test');
const assert = require('node:assert');
const { JSDOM, VirtualConsole } = require('jsdom');

const { extension, stub, harnessReset, makePreview, makePanel, settle } = require('./harness');
const engine = require('../engine');

test.beforeEach(() => harnessReset());

async function marked(template, data = {}) {
    const result = await engine.renderWithDiagnostics(engine.liquidEngine.parse(template), data, '/w/t.liquid', { sources: true });
    return result;
}

const marksOf = html => [...html.matchAll(/<([a-z0-9]+) data-rlp-at="(\d+):(\d+)"/g)].map(m => `${m[1]} ${m[2]}:${m[3]}`);

test('markup from the template is marked with its exact line and column', async () => {
    const { annotated } = await marked('<div>\n  <p class="a">hi {{ name }}</p>\n</div>', { name: 'Ada' });
    assert.deepStrictEqual(marksOf(annotated), ['div 1:1', 'p 2:3']);
    assert.ok(annotated.includes('<p data-rlp-at="2:3" class="a">hi Ada</p>'), 'the mark goes after the name, the rest as it was');
});

test('each time round a loop is marked with the loop body\'s line, trimmed whitespace and {% break %} included', async () => {
    const { annotated } = await marked('{%- for i in (1..2) -%}\n<li>{{ i }}</li>\n{%- endfor %}<b>x</b>');
    assert.deepStrictEqual(marksOf(annotated), ['li 2:1', 'li 2:1', 'b 3:14']);
    const broken = await marked('{% for i in (1..3) %}<em>{{ i }}</em>{% if i == 2 %}{% break %}{% endif %}{% endfor %}<hr>');
    assert.deepStrictEqual(marksOf(broken.annotated), ['em 1:22', 'em 1:22', 'hr 1:87']);
});

test('what a tag, a filter or a captured variable made is marked with the tag or {{ }} that put it on the page', async () => {
    const captured = await marked('{% capture c %}<i>cap</i>{% endcapture %}<span>{{ c }}</span>');
    assert.deepStrictEqual(marksOf(captured.annotated), ['span 1:42', 'i 1:48']);
    const md = await marked('<style>\n p { color: red }\n</style>\n{{ md | markdownify }}', { md: '# T\n\ntext' });
    assert.deepStrictEqual(marksOf(md.annotated), ['style 1:1', 'div 4:1', 'h1 4:1', 'p 4:1']);
    const field = await marked('{% optional "o", title: "T" %}<p>opt</p>{% endoptional %}');
    assert.ok(marksOf(field.annotated).includes('input 1:1'), 'the control: the tag');
    assert.ok(marksOf(field.annotated).includes('p 1:31'), 'its content: its own line');
});

test('the render is the same with or without the marks, and taking them out gives it back', async () => {
    const template = '{% capture c %}<b>{{ x }}</b>{% endcapture %}<p>{{ c | size }} {{ c | escape }}</p>{% editor "e" %}<i>start</i>{% endeditor %}';
    const plain = await engine.renderWithDiagnostics(engine.liquidEngine.parse(template), { x: 'y' }, '/w/t.liquid');
    const withMarks = await marked(template, { x: 'y' });
    assert.strictEqual(withMarks.rendered, plain.rendered, 'a capture, a filter and an editor see the output they always did');
    assert.ok(!plain.rendered.includes('data-rlp-at'));
    assert.strictEqual(engine.stripSources(withMarks.annotated), withMarks.rendered);
});

// ---- in the preview ----

const TEMPLATE = '/w/report.liquid';

test('the page is only marked while the picker is on', async () => {
    stub.workspaceFiles.set(TEMPLATE, '<h1>Title</h1>\n<p>Body</p>');
    const preview = Object.assign(makePreview({ templateUri: TEMPLATE }), { view: 'pdf' });
    const panel = makePanel();
    await extension.refreshHtmlPanel(preview, panel);
    assert.ok(!/<(h1|p) data-rlp-at/.test(panel.webview.html), 'not marked to begin with');

    await extension.setPreviewPicking(preview, panel, true);
    const update = panel.messages[panel.messages.length - 1];
    assert.ok(update.rendered.includes('<p data-rlp-at="2:1">Body</p>'), 'the page');
    const config = JSON.parse(new JSDOM(update.chrome).window.document.getElementById('lp-selectpdf-config').textContent);
    assert.ok(config.html.includes('<p data-rlp-at="2:1">Body</p>'), 'and the PDF preview\'s document');

    const sent = panel.messages.length;
    await extension.setPreviewPicking(preview, panel, false);
    assert.strictEqual(panel.messages.length, sent, 'turning it off needs no render');
    preview.templateDirty = true;
    await extension.refreshHtmlPanel(preview, panel);
    assert.ok(!panel.messages[panel.messages.length - 1].rendered.includes('data-rlp-at'), 'the marks go with the next refresh');
});

test('the picker: the button turns it on, a click on the page goes to its line and does nothing else, Escape stops it', async () => {
    stub.workspaceFiles.set(TEMPLATE, '<h1>Title</h1>\n{% optional "ps" %}<p>PS</p>{% endoptional %}');
    const preview = makePreview({ templateUri: TEMPLATE });
    preview.picking = true;
    const panel = makePanel();
    await extension.refreshHtmlPanel(preview, panel);
    const posted = [];
    const dom = new JSDOM(panel.webview.html, {
        runScripts: 'dangerously',
        virtualConsole: new VirtualConsole(),
        beforeParse(window) { window.acquireVsCodeApi = () => ({ postMessage: message => posted.push(message) }); }
    });
    const { document, MouseEvent, KeyboardEvent } = dom.window;
    const click = el => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    const actions = () => JSON.parse(JSON.stringify(posted.splice(0))).filter(m => m.action !== 'setView');
    try {
        const button = document.querySelector('[data-lp-local="pick-source"]');
        assert.strictEqual(button.getAttribute('data-template'), 'report.liquid');
        click(button);
        assert.deepStrictEqual(actions(), [{ type: 'action', action: 'setPicking', on: true }]);
        assert.strictEqual(document.querySelector('[data-lp-local="pick-source"]').getAttribute('aria-pressed'), 'true');

        const box = document.getElementById('ps');
        click(box);
        assert.strictEqual(box.checked, false, 'the field isn\u2019t ticked');
        assert.deepStrictEqual(actions(), [
            { type: 'action', action: 'setPicking', on: false },
            { type: 'action', action: 'revealTemplate', line: 2, col: 1 }
        ], 'one pick, then it stops');

        click(button);
        actions();
        click(document.querySelector('#lp-rendered-root h1'));
        assert.deepStrictEqual(actions().filter(m => m.action === 'revealTemplate'), [{ type: 'action', action: 'revealTemplate', line: 1, col: 1 }]);

        click(button);
        actions();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.deepStrictEqual(actions(), [{ type: 'action', action: 'setPicking', on: false }]);
        click(box);
        assert.strictEqual(box.checked, true, 'stopped, the page works as before');
    } finally {
        dom.window.close();
    }
});

test('a pick opens the template at its line, and only ever the preview\'s own template', async () => {
    stub.workspaceFiles.set(TEMPLATE, '<h1>Title</h1>\n<p>Body</p>');
    // As the HTML preview command opens it, so its messages are wired.
    const preview = makePreview({ templateUri: TEMPLATE });
    const panel = await extension.openHtmlPreview(preview);
    const listener = panel.webview._listener;
    assert.ok(listener, 'the panel takes messages');
    listener({ type: 'action', action: 'revealTemplate', line: 2, col: 1, file: '/etc/passwd' });
    await settle();
    await settle();
    assert.deepStrictEqual(stub.revealed.map(r => [r.file, r.line, r.character]), [[TEMPLATE, 1, 0]]);
    listener({ type: 'action', action: 'revealTemplate', line: 'x' });
    await settle();
    assert.strictEqual(stub.revealed.length, 1, 'nothing for a position that isn\u2019t one');
});
