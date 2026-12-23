const path = require('path');
const vscode = require('vscode');
const liquid = require('liquidjs');
const templateTests = require('./template-tests');
const updates = require('./updates');
const { registerAuthoring } = require('./authoring');
const dataFiles = require('./data-files');
const { buildSpec, standaloneSpec, SPEC_STYLES } = require('./spec');
const { parseChecks, runChecks, asPreviewShowsIt, acceptCheck, relocateCheck } = require('./output-checks');

// The HTML preview's test builder (see webview/test-builder.js), read once and
// inlined into each preview document.
const BUILDER_SCRIPT = require('fs').readFileSync(path.join(__dirname, 'webview', 'test-builder.js'), 'utf8');
const BUILDER_STYLES = require('fs').readFileSync(path.join(__dirname, 'webview', 'test-builder.css'), 'utf8');
// The HTML preview's "Go to template" picker (see webview/source-picker.js).
const PICKER_SCRIPT = require('fs').readFileSync(path.join(__dirname, 'webview', 'source-picker.js'), 'utf8');
// Its CSS inspector (see webview/css-inspector.js), which looks through the
// picker's view of the PDF preview's pages, so goes after it.
const INSPECTOR_SCRIPT = require('fs').readFileSync(path.join(__dirname, 'webview', 'css-inspector.js'), 'utf8');
// The HTML preview's "SelectPdf pages" view (see webview/selectpdf-pages.js
// and selectpdf-page.js), likewise.
const PAGES_SCRIPT = require('fs').readFileSync(path.join(__dirname, 'webview', 'selectpdf-pages.js'), 'utf8');
const PAGES_STYLES = require('fs').readFileSync(path.join(__dirname, 'webview', 'selectpdf-pages.css'), 'utf8');
// The page geometry (selectpdf-page.js) as a script for the same view, so its
// page settings panel can work out the page for values being tried without
// asking the extension. The module has no dependencies; it's wrapped to hand
// its exports to the view.
const PAGE_GEOMETRY_SCRIPT = '(function () { var module = { exports: {} };\n'
    + require('fs').readFileSync(path.join(__dirname, 'selectpdf-page.js'), 'utf8')
    + '\nwindow.__rlpPageGeometry = module.exports; })();\n';
const { pageGeometry, describeGeometry, definitionPageSettings, readDefinition, DEFINITION_SETTINGS, SELECTPDF_BAND_HEIGHT } = require('./selectpdf-page');
const {
    liquidEngine,
    parseTagArgs,
    tokenLocation,
    snippetOf,
    markdownToHtml,
    registerCustomFilters,
    registerCustomTags,
    pluralize,
    HTML_BLOCK_TAGS,
    HTML_VOID_TAGS,
    HTML_RAW_TAGS,
    tokenizeHtml,
    formatHtml,
    strayClosingTags,
    renderWithDiagnostics,
    diagnostic,
    liquidDiagnostic,
    cleanLiquidMessage,
    jsonDiagnostic,
    duplicateNameDiagnostic,
    escapeHtml,
    renderForTest
} = require('./engine');

function activate(context) {
    let templateStatusBarItem;
    let dataStatusBarItem;

    // Backs the squiggles and Problems-panel entries that mirror each preview's
    // problems pane (see publishDiagnostics).
    _diagnosticCollection = vscode.languages.createDiagnosticCollection('reporterLiquidPreview');
    context.subscriptions.push(_diagnosticCollection);
    let previewContentProvider = new class {
        constructor() {
            this.onDidChangeEmitter = new vscode.EventEmitter();
            this.onDidChange = this.onDidChangeEmitter.event;
            this.previews = {};
        }

        dispose() {
            this.onDidChangeEmitter.dispose();
            this.previews = {};
        }

        async provideTextDocumentContent(uri) {
            let queryParmeters = new URLSearchParams(uri.query);
            let previewId = queryParmeters.get('id');
            let preview = this.previews[previewId];
            // A preview tab left over from an earlier session (restored when
            // the window reloads) has nothing behind it any more.
            if (!preview) return 'This preview is from an earlier session. Open the preview again from the template.';

            if (preview.templateUri && preview.templateDirty) {
                try {
                    let templateDocument = await vscode.workspace.openTextDocument(preview.templateUri);
                    preview.template = liquidEngine.parse(templateDocument.getText());
                    preview.templateDirty = false;
                    templateStatusBarItem.text = '$(check) Template';
                    templateStatusBarItem.tooltip = 'All good!';
                } catch (err) {
                    templateStatusBarItem.text = '$(x) Template';
                    templateStatusBarItem.tooltip = err.message;
                }
            }

            if (preview.dataUri && preview.dataDirty) {
                try {
                    let dataDocument = await vscode.workspace.openTextDocument(preview.dataUri);
                    preview.data = JSON.parse(dataDocument.getText());
                    preview.dataDirty = false;
                    dataStatusBarItem.text = '$(check) Data';
                    dataStatusBarItem.tooltip = 'All good!';
                } catch (err) {
                    dataStatusBarItem.text = '$(x) Data';
                    dataStatusBarItem.tooltip = err.message;
                }
            }

            return await liquidEngine.render(preview.template, preview.data);
        }
    }
    context.subscriptions.push(previewContentProvider);

    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('reporter-liquid-preview', previewContentProvider));
    // A closed preview is forgotten, so its template and data aren't held on to.
    if (typeof vscode.workspace.onDidCloseTextDocument === 'function') {
        context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
            if (!document.uri || document.uri.scheme !== 'reporter-liquid-preview') return;
            const id = new URLSearchParams(document.uri.query).get('id');
            if (id) delete previewContentProvider.previews[id];
        }));
    }

    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.preview', async () => {
        let document = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
        if (document) {
            let preview = createNewPreview(document);
            await updatePreviewDataFile(preview);
            previewContentProvider.previews[preview.id] = preview;

            let doc = await vscode.workspace.openTextDocument(preview.uri());
            await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false, viewColumn: vscode.ViewColumn.Beside });
        }
    }));

    // Full HTML preview panels (liquid-stripped), keyed by preview id
    let htmlFullPreviews = {};

    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.htmlPreview', async () => {
        let document = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
        if (document) {
            let preview = createNewPreview(document);
            await updatePreviewDataFile(preview);
            await openHtmlPreview(preview);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.fullHtmlPreview', async () => {
        let document = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
        if (document) {
            let preview = createNewPreview(document);

            let workspaceFolders = (vscode.workspace.workspaceFolders || []).map(f => f.uri);
            let panel = vscode.window.createWebviewPanel(
                'shopifyLiquidFullHtmlPreview',
                'Full HTML Preview: ' + path.basename(document.fileName),
                vscode.ViewColumn.Beside,
                // retainContextWhenHidden keeps the webview alive when its tab is
                // hidden, preserving scroll position and toggle state on return.
                // Scripts are needed only for the in-place update listener in
                // buildPreviewHtml; the preview content itself uses none.
                { enableScripts: true, localResourceRoots: workspaceFolders, retainContextWhenHidden: true }
            );

            htmlFullPreviews[preview.id] = { preview, panel };
            wirePreviewMessages(panel, { exportSpec: () => exportSpec(preview.templateUri) });
            refreshWhenShown(preview, panel, () => refreshHtmlFullPanel(preview, panel));

            await queueRefresh(preview, () => refreshHtmlFullPanel(preview, panel));

            panel.onDidDispose(() => {
                delete htmlFullPreviews[preview.id];
                forgetPreview(preview);
                clearPreviewDiagnostics(preview);
            });
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.exportSpec', async () => {
        let document = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
        if (document) await exportSpec(document.fileName);
    }));

    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(textDocumentChangeEvent => {
        // Saving, or only the dirty state changing, changes nothing to render.
        const changes = textDocumentChangeEvent.contentChanges;
        if (Array.isArray(changes) && changes.length === 0) return;

        // Update text previews
        let documentPreviews = getDocumentPreviews(previewContentProvider, textDocumentChangeEvent.document);
        for (let documentPreview of documentPreviews) {
            if (documentPreview.isTemplate || documentPreview.isData) {
                // OR the flags in: a template edit that failed to parse leaves
                // templateDirty set, and a later edit to the data file must not
                // clear it or the stale template is never re-parsed.
                documentPreview.preview.templateDirty = documentPreview.preview.templateDirty || documentPreview.isTemplate;
                documentPreview.preview.dataDirty = documentPreview.preview.dataDirty || documentPreview.isData;

                previewContentProvider.onDidChangeEmitter.fire(documentPreview.preview.uri());
            }
        }

        // Update HTML previews, once typing pauses (see afterTyping), and only
        // those in view (see refreshIfShown).
        for (let id in htmlPreviews) {
            let { preview, panel } = htmlPreviews[id];
            let isTemplate = preview.templateUri === textDocumentChangeEvent.document.fileName;
            let isData = preview.dataUri === textDocumentChangeEvent.document.fileName;
            if (isTemplate || isData) {
                preview.templateDirty = preview.templateDirty || isTemplate;
                preview.dataDirty = preview.dataDirty || isData;
                afterTyping(preview, () => refreshIfShown(preview, panel, () => refreshHtmlPanel(preview, panel)));
            }
        }

        // Update full HTML previews
        for (let id in htmlFullPreviews) {
            let { preview, panel } = htmlFullPreviews[id];
            if (preview.templateUri === textDocumentChangeEvent.document.fileName) {
                afterTyping(preview, () => refreshIfShown(preview, panel, () => refreshHtmlFullPanel(preview, panel)));
            }
        }
    }));

    // The SelectPdf pages view draws from these settings, and the CSS
    // inspector is turned on by one, so open HTML previews are rendered again
    // when they change.
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (!['selectPdf', 'inspectOnHover'].some(name => event.affectsConfiguration('reporterLiquidPreview.' + name))) return;
        for (let id in htmlPreviews) {
            let { preview, panel } = htmlPreviews[id];
            refreshIfShown(preview, panel, () => refreshHtmlPanel(preview, panel));
        }
    }));

    // The stylesheets the previews use (see findCssPaths) are linked once, when
    // a panel opens. When one is saved, added or removed the open panels are
    // given the links again, and the HTML previews rendered again so the
    // SelectPdf pages view pages with the new styles.
    const cssWatcher = vscode.workspace.createFileSystemWatcher('**/*.css');
    const onCssChanged = uri => {
        const changed = uri && uri.fsPath;
        if (!changed) return;
        const refreshLinks = ({ preview, panel }) => {
            if (!panel._rlpInitialized || !usesCssFile(preview.templateUri, changed)) return false;
            panel.webview.postMessage({ type: 'css', links: buildCssLinks(preview.templateUri, panel.webview, Date.now()) });
            return true;
        };
        for (let id in htmlPreviews) {
            if (refreshLinks(htmlPreviews[id])) {
                const { preview, panel } = htmlPreviews[id];
                refreshIfShown(preview, panel, () => refreshHtmlPanel(preview, panel));
            }
        }
        for (let id in htmlFullPreviews) refreshLinks(htmlFullPreviews[id]);
    };
    context.subscriptions.push(cssWatcher, cssWatcher.onDidChange(onCssChanged), cssWatcher.onDidCreate(onCssChanged), cssWatcher.onDidDelete(onCssChanged));

    // A template's definition.json sets its page (see templateDefinition), so
    // the HTML previews of the templates beside it are paged again when it's
    // saved, added or removed.
    const definitionWatcher = vscode.workspace.createFileSystemWatcher('**/definition.json');
    const onDefinitionChanged = uri => {
        const dir = uri && uri.fsPath && path.dirname(uri.fsPath);
        if (!dir) return;
        for (let id in htmlPreviews) {
            const { preview, panel } = htmlPreviews[id];
            if (preview.templateUri && path.dirname(preview.templateUri) === dir) refreshIfShown(preview, panel, () => refreshHtmlPanel(preview, panel));
        }
    };
    context.subscriptions.push(definitionWatcher, definitionWatcher.onDidChange(onDefinitionChanged), definitionWatcher.onDidCreate(onDefinitionChanged), definitionWatcher.onDidDelete(onDefinitionChanged));

    templateStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    templateStatusBarItem.show();
    context.subscriptions.push(templateStatusBarItem);

    dataStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    dataStatusBarItem.show();
    context.subscriptions.push(dataStatusBarItem);

    registerTemplateTests(context);
    registerUpdates(context);
    registerAuthoring(context, {
        readText: readWorkspaceText,
        suiteFiles: discoverSuiteFiles,
        parseSuite: templateTests.parseSuite,
        render: async (text, data, file) => (await renderForTest(text, data, file)).html,
        previews: () => Object.keys(htmlPreviews).map(id => htmlPreviews[id].preview)
    });
}

function joinWithAnd(parts) {
    if (parts.length <= 1) return parts.join('');
    return parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
}

// The HTML source view's plumbing shared by both HTML previews. Webview
// scripts are disabled, so the swap is wired up purely with CSS body:has().
// The rendered document keeps its white page (it previews the finished,
// printed document), but the source view follows the VS Code theme via the
// --vscode-* variables the editor injects into webviews; the fallbacks keep
// the rules harmless outside VS Code (e.g. in the standalone export).
const viewSourceStyles = `
  #lp-chrome { display: contents; }
  .lp-toolbar { position: sticky; top: 0; z-index: 9000; display: flex; flex-wrap: wrap; gap: 6px 18px; background: white; margin: -8px -8px 10px -8px; padding: 8px 10px; border-bottom: 1px solid #e0e0e0; }
  .lp-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #444; cursor: pointer; user-select: none; }
  .lp-toggle input { margin: 0; }
  /* The views, as tabs: a radio group, so the swap between them stays pure
     CSS (body:has(#id:checked)) and the arrow keys move between them. */
  .lp-tabs { display: inline-flex; align-self: stretch; gap: 2px; margin: -8px 0 -8px -4px; font: 12px sans-serif; }
  .lp-tab { position: relative; display: inline-flex; align-items: center; padding: 8px 10px; color: #555; border-bottom: 2px solid transparent; cursor: pointer; user-select: none; }
  .lp-tab input { position: absolute; opacity: 0; pointer-events: none; }
  .lp-tab:hover { color: #000; }
  .lp-tab:has(input:checked) { color: #000; font-weight: 600; border-bottom-color: #0078d4; }
  .lp-tab:has(input:focus-visible) { outline: 1px solid #0078d4; outline-offset: -2px; }
  .lp-action { margin-left: auto; font: 12px sans-serif; color: #444; background: #f3f3f3; border: 1px solid #d0d0d0; border-radius: 3px; padding: 1px 8px; cursor: pointer; }
  .lp-action:hover { background: #e8e8e8; }
  .lp-action.lp-reset { margin-left: 0; }
  .lp-source { display: none; }
  .lp-source-hint { font-family: sans-serif; font-size: 12px; color: var(--vscode-descriptionForeground, #444); margin-bottom: 8px; }
  .lp-source pre .lp-source-block { display: block; }
  .lp-source pre { background: none; border: none; margin: 0; padding: 2px 4px; color: var(--vscode-editor-foreground, #333); font-family: var(--vscode-editor-font-family, "SF Mono", Monaco, Menlo, Consolas, monospace); font-size: var(--vscode-editor-font-size, 12px); line-height: 1.5; white-space: pre-wrap; word-break: break-word; cursor: text; }

  .lp-tk-tag, .lp-tk-doctype, .lp-tk-punct { color: #800000; }
  .lp-tk-attr { color: #e50000; }
  .lp-tk-str { color: #0000ff; }
  .lp-tk-comment { color: #008000; }
  body.vscode-dark .lp-tk-tag, body.vscode-dark .lp-tk-doctype,
  body.vscode-high-contrast .lp-tk-tag, body.vscode-high-contrast .lp-tk-doctype { color: #569cd6; }
  body.vscode-dark .lp-tk-punct, body.vscode-high-contrast .lp-tk-punct { color: #808080; }
  body.vscode-dark .lp-tk-attr, body.vscode-high-contrast .lp-tk-attr { color: #9cdcfe; }
  body.vscode-dark .lp-tk-str, body.vscode-high-contrast .lp-tk-str { color: #ce9178; }
  body.vscode-dark .lp-tk-comment, body.vscode-high-contrast .lp-tk-comment { color: #6a9955; }
  body:has(#lp-show-source:checked) { background-color: var(--vscode-editor-background, white); }
  body:has(#lp-show-source:checked) .lp-toggle,
  body:has(#lp-show-source:checked) .lp-tab { color: var(--vscode-foreground, #444); }
  body:has(#lp-show-source:checked) .lp-toolbar { background: var(--vscode-editor-background, white); border-bottom-color: var(--vscode-panel-border, #e0e0e0); }
  body:has(#lp-show-source:checked) #lp-rendered-root,
  body:has(#lp-show-source:checked) #lp-rendered-root ~ * { display: none; }
  body:has(#lp-show-source:checked) .lp-source { display: block; }`;

const htmlPreviewStyles = `
  .rlp-markdown > :first-child { margin-top: 0; }
  .rlp-markdown > :last-child { margin-bottom: 0; }
  .editor { border-radius: 4px; padding: 8px 12px; margin: 8px 0; }
  .editor:has(input[type="checkbox"]) { border: 2px dashed #388e3c; background: #f1f8e9; }
  .editor:has(input[type="radio"]) { border: 2px solid #1976d2; background: #e3f2fd; }
  .editor:has(input[type="text"]), .editor:has(textarea) { border: 2px solid #f57c00; background: #fff8e1; }
  .editor:has(input[type="radio"]) label { display: block; padding: 6px 10px; margin: 4px 0; border: 1px solid #90caf9; border-radius: 3px; background: white; }
  .editor-intro { display: block; font-size: 11px; font-weight: bold; font-family: sans-serif; margin-bottom: 4px; }
  /* "Go to template" (see webview/source-picker.js). */
  .lp-pick + .lp-action { margin-left: 0; }
  .lp-action.lp-pick[aria-pressed="true"] { background: #0078d4; border-color: #0078d4; color: white; }
  body:has(#lp-show-source:checked) .lp-pick, body.lp-building .lp-pick { display: none; }
  body.lp-picking #lp-rendered-root, body.lp-picking #lp-rendered-root *, body.lp-picking .lp-sheet { cursor: crosshair !important; }
  #lp-rendered-root .lp-pick-hover { outline: 2px solid #0078d4 !important; outline-offset: -1px !important; background-color: rgba(0, 120, 212, 0.08) !important; }
  .lp-pick-tip { position: fixed; z-index: 9700; pointer-events: none; font: 11px sans-serif; color: #fff; background: #0078d4; padding: 2px 6px; border-radius: 3px; white-space: nowrap; }`
    + viewSourceStyles;

// Syntax-highlight a tag's markup: punctuation, tag name, attribute names and
// quoted values each get a token span. All token text is escaped, and the
// combined textContent of the output equals the input exactly — the
// scroll-sync script and copy behaviour rely on that.
function highlightTagMarkup(text) {
    const m = text.match(/^(<\/?)([a-zA-Z][a-zA-Z0-9-]*)/);
    if (!m) return `<span class="lp-tk-punct">${escapeHtml(text)}</span>`;
    let out = `<span class="lp-tk-punct">${escapeHtml(m[1])}</span><span class="lp-tk-tag">${escapeHtml(m[2])}</span>`;
    const rest = text.slice(m[0].length);
    let j = 0;
    while (j < rest.length) {
        const c = rest[j];
        if (/\s/.test(c)) {
            let k = j;
            while (k < rest.length && /\s/.test(rest[k])) k++;
            out += rest.slice(j, k);
            j = k;
        } else if (c === '"' || c === "'") {
            let k = rest.indexOf(c, j + 1);
            k = k === -1 ? rest.length : k + 1;
            out += `<span class="lp-tk-str">${escapeHtml(rest.slice(j, k))}</span>`;
            j = k;
        } else if (c === '=' || c === '>' || c === '/') {
            out += `<span class="lp-tk-punct">${escapeHtml(c)}</span>`;
            j++;
        } else {
            let k = j;
            while (k < rest.length && !/[\s=>\/"']/.test(rest[k])) k++;
            out += `<span class="lp-tk-attr">${escapeHtml(rest.slice(j, k))}</span>`;
            j = k;
        }
    }
    return out;
}

// Convert HTML source text into escaped, token-coloured markup for the source
// views, so the source reads like VS Code's own HTML highlighting. Colours
// follow the editor's default light/dark themes (see the .lp-tk-* rules).
function highlightHtml(html) {
    let out = '';
    for (const tok of tokenizeHtml(html)) out += highlightToken(tok);
    return out;
}

function highlightToken(tok) {
    if (tok.type === 'text') return escapeHtml(tok.text);
    if (tok.type === 'raw') {
        return highlightTagMarkup(tok.openTag) + escapeHtml(tok.body)
            + (tok.closeTag ? highlightTagMarkup(tok.closeTag) : '');
    }
    if (tok.kind === 'comment') return `<span class="lp-tk-comment">${escapeHtml(tok.text)}</span>`;
    if (tok.kind === 'doctype') return `<span class="lp-tk-doctype">${escapeHtml(tok.text)}</span>`;
    return highlightTagMarkup(tok.text);
}

// highlightHtml, in blocks of SOURCE_BLOCK_LINES lines (see .lp-source-block).
// As one run of inline text, a long page's source took Chromium tens of
// seconds to lay out, each time the HTML source tab was shown or measured;
// as blocks it takes a fraction of a second. Blocks end after a newline in
// the text between tags, never inside a token, so the text is unchanged:
// each block's last newline ends its last line, as it would in one block.
const SOURCE_BLOCK_LINES = 200;

function highlightHtmlInBlocks(html, size = SOURCE_BLOCK_LINES) {
    const blocks = [];
    let out = '';
    let lines = 0;
    for (const tok of tokenizeHtml(html)) {
        if (tok.type !== 'text') {
            out += highlightToken(tok);
            continue;
        }
        const parts = tok.text.split('\n');
        for (let i = 0; i < parts.length; i++) {
            out += escapeHtml(parts[i]);
            if (i === parts.length - 1) continue;
            out += '\n';
            if (++lines % size === 0) {
                blocks.push(out);
                out = '';
            }
        }
    }
    if (out) blocks.push(out);
    return blocks.map(block => `<span class="lp-source-block">${block}</span>`).join('');
}

// Content of the Full HTML Preview, which shows the template spec (see
// spec.js), in two parts: 'chrome' is the extension's own toolbar and
// 'rendered' is the spec. They are kept in separate containers (chrome first)
// so malformed HTML in the template can never swallow the toolbar.
function buildFullPreviewContent(templateText, templateUri) {
    const built = buildSpec(templateText, { fileName: templateUri ? path.basename(templateUri) : '', revealFile: templateUri });
    const notes = built.stats.notes
        ? `<label class="lp-toggle"><input type="checkbox" id="sp-hide-notes"> Hide ${pluralize(built.stats.notes, 'author note')}</label>`
        : '';
    const toolbar = `<div class="sp-toolbar">${notes}<span class="sp-quiet">Click a reference to go to its line.</span><button type="button" class="sp-push" data-lp-action="exportSpec">Export to share or print\u2026</button></div>`;
    return { chrome: toolbar, rendered: built.body };
}

// Save the spec as a file of its own, with the template's stylesheets inlined,
// to open in a browser and print to PDF.
async function exportSpec(templateUri) {
    try {
        const document = await vscode.workspace.openTextDocument(templateUri);
        const fileName = path.basename(templateUri);
        const built = buildSpec(document.getText(), { fileName });
        const html = standaloneSpec(built, { fileName, css: readCssContents(templateUri) });
        const target = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(templateUri.replace(/\.liquid$/i, '') + '.spec.html'),
            filters: { HTML: ['html'] },
            saveLabel: 'Export spec'
        });
        if (!target) return;
        require('fs').writeFileSync(target.fsPath, html, 'utf8');
        const open = 'Open in browser';
        const picked = await vscode.window.showInformationMessage(`Saved the spec for ${fileName} (${built.version ? `${built.version.name} ${built.version.value}` : `fingerprint ${built.stamp}`}) to ${path.basename(target.fsPath)}. Open it in a browser to print it or save it as a PDF.`, open);
        if (picked === open) await vscode.env.openExternal(target);
    } catch (err) {
        vscode.window.showErrorMessage(`Reporter Liquid Preview: could not export the spec (${err.message})`);
    }
}

async function refreshHtmlFullPanel(preview, panel) {
    let diagnostics = [];
    let content = null;

    try {
        let templateDocument = await vscode.workspace.openTextDocument(preview.templateUri);
        let templateText = templateDocument.getText();
        // The spec is built by its own scanner, which recovers from a missing
        // end tag instead of failing on it, so it can say that a section is
        // unclosed, but not which line to go and fix. Parse the
        // template as well, purely to borrow LiquidJS's exact position for the
        // first structural problem.
        try {
            liquidEngine.parse(templateText);
        } catch (err) {
            diagnostics.push(liquidDiagnostic('Template error', err, preview.templateUri));
        }
        content = buildFullPreviewContent(templateText, preview.templateUri);
        preview.lastRenderedHtml = content;
    } catch (err) {
        diagnostics.push(liquidDiagnostic('Template error', err, preview.templateUri));
        content = preview.lastRenderedHtml || { chrome: '', rendered: '' };
    }

    publishDiagnostics(preview, diagnostics);
    updatePreviewPanel(panel, preview, content.chrome + buildErrorPaneHtml(diagnostics), content.rendered, SPEC_STYLES);
}

// Run panel refreshes for one preview one at a time. The change handler is
// async and fires on every keystroke, so without a queue two refreshes overlap:
// they race on the shared warning buffer, and whichever render finishes last
// wins, which can leave the pane showing an older version of the template.
//
// A refresh reads the template and data as they are when it starts, so one
// that is still waiting its turn already covers any edit made since it was
// queued: another isn't queued behind it. Typing faster than the preview
// renders then costs one render per render's worth of typing, not one per key.
function queueRefresh(preview, run) {
    if (preview.refreshPending) return preview.refreshPending;
    const start = () => {
        preview.refreshPending = null;
        return run();
    };
    const next = (preview.refreshQueue || Promise.resolve()).then(start, start);
    preview.refreshPending = next;
    preview.refreshQueue = next.catch(() => { });
    return next;
}

// Refresh a preview only if its panel can be seen. One that's hidden (a tab
// behind another) is marked out of date instead and refreshed when it's shown
// again (see refreshWhenShown): every open preview re-rendering on every edit
// is what made several of them slow each other down.
function refreshIfShown(preview, panel, refresh) {
    if (panel.visible === false) {
        preview.outOfDate = true;
        return Promise.resolve();
    }
    preview.outOfDate = false;
    return queueRefresh(preview, refresh);
}

function refreshWhenShown(preview, panel, refresh) {
    if (typeof panel.onDidChangeViewState !== 'function') return;
    panel.onDidChangeViewState(() => {
        if (panel.visible && preview.outOfDate) refreshIfShown(preview, panel, refresh);
    });
}

// Edits come a keystroke at a time. A preview is refreshed once they pause for
// EDIT_PAUSE_MS, or every EDIT_MAX_WAIT_MS during a long burst, so it keeps
// up with typing without rendering for every key: the extension host is
// shared with every other extension, and rendering back to back starves them.
const EDIT_PAUSE_MS = 150;
const EDIT_MAX_WAIT_MS = 1000;

function afterTyping(preview, run) {
    const now = Date.now();
    if (!preview.typingTimer) preview.typingSince = now;
    clearTimeout(preview.typingTimer);
    const wait = Math.max(0, Math.min(EDIT_PAUSE_MS, preview.typingSince + EDIT_MAX_WAIT_MS - now));
    preview.typingTimer = setTimeout(() => {
        preview.typingTimer = null;
        if (!preview.closed) run();
    }, wait);
}

// A closed preview: nothing waiting to refresh it may run.
function forgetPreview(preview) {
    preview.closed = true;
    clearTimeout(preview.typingTimer);
    preview.typingTimer = null;
}

// Push new content into a preview panel: the first call sets the full webview
// document, later calls patch it in place via a message (see buildPreviewHtml)
// so the view isn't reloaded on every edit.
function updatePreviewPanel(panel, preview, chrome, rendered, styles, builder = null, pages = false) {
    rendered = balanced(rendered);
    if (panel._rlpInitialized) {
        panel.webview.postMessage({ type: 'update', chrome, rendered });
    } else {
        let cssLinks = buildCssLinks(preview.templateUri, panel.webview);
        panel.webview.html = buildPreviewHtml(cssLinks, chrome, rendered, styles, builder, { pages, cspSource: panel.webview.cspSource || '' });
        panel._rlpInitialized = true;
    }
}

// HTML preview panels, keyed by preview id. Module-level so a preview can be
// opened from elsewhere than its command — the test report's "Edit test".
const htmlPreviews = {};

// Show `preview` (see createNewPreview) in a new HTML preview panel beside the
// active editor. `preview.builderEdit`, when set, opens the test builder on
// that test as soon as the page loads.
async function openHtmlPreview(preview) {
    let workspaceFolders = (vscode.workspace.workspaceFolders || []).map(f => f.uri);
    let panel = vscode.window.createWebviewPanel(
        'shopifyLiquidHtmlPreview',
        'HTML Preview: ' + path.basename(preview.templateUri),
        vscode.ViewColumn.Beside,
        // retainContextWhenHidden keeps the webview alive when its tab is
        // hidden, preserving scroll position and toggle state on return.
        // Scripts run the in-place update listener and the test builder.
        { enableScripts: true, localResourceRoots: workspaceFolders, retainContextWhenHidden: true }
    );

    htmlPreviews[preview.id] = { preview, panel };
    wirePreviewMessages(panel, {
        saveBuiltTest: message => saveBuiltTest(preview, panel, message),
        listBuiltTests: () => listBuiltTests(preview, panel),
        // The reader ticked, chose or typed in one of the template's fields
        // (see the webview script): keep the answer and render with it.
        setField: message => {
            if (typeof message.name !== 'string' || !message.name) return;
            preview.fieldAnswers = Object.assign({}, preview.fieldAnswers, { [message.name]: String(message.value === undefined ? '' : message.value) });
            return queueRefresh(preview, () => refreshHtmlPanel(preview, panel));
        },
        resetFields: () => {
            preview.fieldAnswers = {};
            return queueRefresh(preview, () => refreshHtmlPanel(preview, panel));
        },
        // Page settings tried in the PDF preview's panel, to keep.
        saveSelectPdfSettings: message => saveSelectPdfSettings(message.settings, preview.templateUri),
        // The reader chose a tab: see setPreviewView.
        setView: message => setPreviewView(preview, panel, message.view),
        // "Go to template" was turned on or off: see setPreviewPicking.
        setPicking: message => setPreviewPicking(preview, panel, message.on === true),
        // "Go to template": the reader picked part of the page, marked with
        // the line that made it (see annotateSources). Only ever this
        // preview's own template is opened.
        revealTemplate: message => {
            const line = Number(message.line);
            const col = Number(message.col);
            if (!preview.templateUri || !Number.isInteger(line) || line < 1) return;
            return revealInEditor(preview.templateUri, line, Number.isInteger(col) && col > 0 ? col : 1);
        }
    });
    refreshWhenShown(preview, panel, () => refreshHtmlPanel(preview, panel));

    await queueRefresh(preview, () => refreshHtmlPanel(preview, panel));

    panel.onDidDispose(() => {
        delete htmlPreviews[preview.id];
        forgetPreview(preview);
        clearPreviewDiagnostics(preview);
    });
    return panel;
}

// The HTML preview's tabs, as the webview names them (see buildPreviewHtml).
// Only the tab showing is given what it needs: the PDF preview's document
// (rendered a second time, as it is read) and the highlighted HTML source are
// each bigger than the page itself, so building both on every edit for tabs
// nobody was looking at was most of the cost of a refresh.
const PREVIEW_VIEWS = ['edit', 'pdf', 'source'];

function setPreviewView(preview, panel, view) {
    const next = PREVIEW_VIEWS.includes(view) ? view : 'edit';
    const before = preview.view || 'edit';
    preview.view = next;
    // The Edit tab is in every refresh; another one is filled in now.
    if (next !== before && next !== 'edit') return queueRefresh(preview, () => refreshHtmlPanel(preview, panel));
}

// "Go to template" is picking: the page is sent again with each element
// marked with the template line that made it, and is while picking goes on.
// Turned off, the marks go with the next refresh.
function setPreviewPicking(preview, panel, on) {
    const before = !!preview.picking;
    preview.picking = on;
    if (on && !before) return queueRefresh(preview, () => refreshHtmlPanel(preview, panel));
}

// Output as the preview displays it (see asPreviewShowsIt): the tree the
// checks see, with every element closed and stray closing tags dropped, so no
// stray </div> can close the preview's own container. Falls back to the output
// as it is if it can't be parsed, rather than showing nothing.
function balanced(html) {
    try {
        return asPreviewShowsIt(html);
    } catch (err) {
        return html;
    }
}

// A warning for each closing tag in the output that closes nothing it opened.
// The preview drops them, but a browser showing the whole page — Reporter's —
// may let one close an element around the document, and everything after it
// falls out of its section. There is no template line to point at (the tag may
// come from anywhere, loops included), so the text after it says where.
function strayTagDiagnostics(rendered, file) {
    return strayClosingTags(rendered).map(stray => diagnostic(
        'warning',
        'Unbalanced HTML',
        `The output has a ${stray.tag} that closes nothing it opened${stray.followedBy ? `, just before \u201c${stray.followedBy}\u201d` : ', at the end'}. `
            + `The preview ignores it, but a browser showing the whole page may close the wrong element there and push the rest of the document out of its section. `
            + `Remove the extra ${stray.tag} from the template (the HTML source tab shows the output around it).`,
        file,
        null
    ));
}

async function refreshHtmlPanel(preview, panel) {
    let diagnostics = [];
    // Set when the file on disk no longer parses: the render below then runs
    // against the last version that did, so anything it reports describes a
    // template that is no longer there. Those positions would send the reader
    // to whatever now sits on that line, so they are dropped and only the parse
    // error — which is current, and the thing to fix — is reported.
    let templateIsStale = false;

    if (preview.templateUri && preview.templateDirty) {
        try {
            let templateDocument = await vscode.workspace.openTextDocument(preview.templateUri);
            preview.template = liquidEngine.parse(templateDocument.getText());
            preview.templateDirty = false;
        } catch (err) {
            // Keep the previously parsed template so rendering can still proceed
            diagnostics.push(liquidDiagnostic('Template error', err, preview.templateUri));
            templateIsStale = true;
        }
    }

    if (preview.dataUri && preview.dataDirty) {
        let dataText = '';
        try {
            let dataDocument = await vscode.workspace.openTextDocument(preview.dataUri);
            dataText = dataDocument.getText();
            preview.data = JSON.parse(dataText);
            preview.dataDirty = false;
        } catch (err) {
            // Keep the previously parsed data so rendering can still proceed
            diagnostics.push(jsonDiagnostic('Data error', err, dataText, preview.dataUri));
        }
    }

    // The data, with the answers given in this preview over the ones in it.
    const data = dataWithAnswers(preview);
    // `rendered` is the output as the template made it, for the problems and
    // the HTML source; `shown` is what the page shows. While "Go to template"
    // is picking, that's the same with each element marked with the template
    // line that made it (see annotateSources); otherwise it's `rendered`: the
    // marks add about as much again to the page, and are only of use then.
    const sources = !!preview.picking;
    let rendered;
    let shown;
    try {
        const result = await renderWithDiagnostics(preview.template, data, preview.templateUri, { sources });
        rendered = result.rendered;
        shown = sources ? result.annotated : rendered;
        preview.lastRenderedHtml = rendered;
        preview.lastShownHtml = shown;
        if (!templateIsStale) diagnostics.push(...result.diagnostics, ...strayTagDiagnostics(rendered, preview.templateUri));
    } catch (err) {
        if (!templateIsStale) diagnostics.push(liquidDiagnostic('Render error', err, preview.templateUri));
        rendered = preview.lastRenderedHtml || '';
        shown = preview.lastShownHtml || rendered;
    }

    // A definition.json that's there but can't be read pages the template on
    // the wrong page, so say so, against the file.
    const definition = templateDefinition(preview.templateUri);
    if (definition && definition.error) diagnostics.push(diagnostic('warning', 'Page settings', `${definition.error}.`, definition.file, { line: 1, col: 1, snippet: '' }));

    publishDiagnostics(preview, diagnostics);
    const defaultName = preview.dataUri ? path.basename(preview.dataUri, path.extname(preview.dataUri)) : '';
    const view = preview.view || 'edit';
    // The Edit tab shows the document as it is filled in. The PDF is made from
    // the document as it is read, with the answers applied and no controls, so
    // that is rendered too when the PDF preview tab is showing, for it to page.
    // The tab's page settings go either way, for the toolbar and its panel.
    let paged = null;
    if (view === 'pdf') {
        try {
            const result = await renderWithDiagnostics(preview.template, data, preview.templateUri, { mode: 'view', sources });
            paged = sources ? result.annotated : result.rendered;
        } catch (err) {
            paged = shown;
        }
    }
    const selectPdf = selectPdfConfig(preview.templateUri, paged, panel.webview, { content: view === 'pdf' });
    const answered = Object.keys(preview.fieldAnswers || {}).length;
    const chrome = buildHtmlPreviewChrome(rendered, selectPdf, { answered, source: view === 'source', templateName: preview.templateUri ? path.basename(preview.templateUri) : '', inspect: inspectConfig(preview.templateUri) });
    updatePreviewPanel(panel, preview, chrome + buildErrorPaneHtml(diagnostics), shown, htmlPreviewStyles, { defaultName, edit: preview.builderEdit || null }, true);
}

// The preview's data with the answers given in the preview itself (ticking,
// choosing and typing in the rendered fields) laid over its `fields`. They
// last as long as the preview: the data file isn't written to.
function dataWithAnswers(preview) {
    const answers = preview.fieldAnswers;
    if (!answers || Object.keys(answers).length === 0) return preview.data;
    const data = preview.data && typeof preview.data === 'object' ? preview.data : {};
    const given = data.fields && typeof data.fields === 'object' && !Array.isArray(data.fields) ? data.fields : {};
    return Object.assign({}, data, { fields: Object.assign({}, given, answers) });
}

// The reporterLiquidPreview.selectPdf.* settings, as set (see package.json).
const SELECT_PDF_SETTINGS = [
    'pageSize', 'customPageSize', 'orientation',
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    'webPageWidth', 'cssMediaType', 'fitWideContent', 'allowContentHeightResize',
    'customCss', 'header', 'footer', 'keepLinesTogether', 'pageMarginSides', 'textSpacing'
];

// The settings the PDF preview's page settings panel can try, and save.
const TUNABLE_SELECT_PDF_SETTINGS = [
    'pageSize', 'orientation', 'webPageWidth',
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    'header', 'footer', 'cssMediaType', 'fitWideContent', 'allowContentHeightResize',
    'keepLinesTogether', 'pageMarginSides', 'textSpacing'
];

// Save page settings tried in the PDF preview to the workspace's settings
// (.vscode/settings.json), so everyone working in it pages the same way; to
// the user's own when no folder is open. Only the ones that differ are
// written. Changing them pages every open preview again (see activate).
// A template with a definition.json takes its page size, header and footer from
// it, so those aren't saved for it: saved, they'd do nothing for it.
async function saveSelectPdfSettings(values, templateUri = null) {
    if (!values || typeof values !== 'object') return;
    const found = templateDefinition(templateUri);
    const fromDefinition = found && !found.error ? DEFINITION_SETTINGS : [];
    const skipped = fromDefinition.filter(name => Object.prototype.hasOwnProperty.call(values, name));
    const config = vscode.workspace.getConfiguration('reporterLiquidPreview');
    const toWorkspace = (vscode.workspace.workspaceFolders || []).length > 0;
    const target = toWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    const changed = [];
    try {
        for (const name of TUNABLE_SELECT_PDF_SETTINGS) {
            if (!Object.prototype.hasOwnProperty.call(values, name) || fromDefinition.includes(name)) continue;
            const value = values[name];
            if (JSON.stringify(config.get('selectPdf.' + name)) === JSON.stringify(value)) continue;
            await config.update('selectPdf.' + name, value, target);
            changed.push(name);
        }
    } catch (err) {
        vscode.window.showErrorMessage(`Reporter Liquid Preview: could not save the page settings (${err.message})`);
        return;
    }
    const where = toWorkspace ? 'the workspace settings (.vscode/settings.json)' : 'your user settings';
    const notSaved = skipped.length
        ? ` The ${skipped.join(', ')} tried come from this template's definition.json, so weren't saved: change its select.* settings to keep them.`
        : '';
    vscode.window.showInformationMessage((changed.length
        ? `Saved ${pluralize(changed.length, 'page setting')} to ${where}: ${changed.map(name => 'selectPdf.' + name).join(', ')}.`
        : skipped.length ? 'No page settings were saved.' : 'The page settings were already saved.') + notSaved);
}

function readSelectPdfSettings() {
    const config = vscode.workspace.getConfiguration('reporterLiquidPreview');
    const out = {};
    for (const name of SELECT_PDF_SETTINGS) {
        const value = config.get('selectPdf.' + name);
        if (value !== undefined) out[name] = value;
    }
    return out;
}

// What the SelectPdf pages view pages: the output as the template produced
// it (SelectPdf gets the whole document, not the balanced fragment the
// rendered view shows), the workspace CSS the preview links, and the page.
// Without `content` the output and the CSS are left out (html and css are
// null): the page alone, for the toolbar while the PDF preview tab isn't
// showing.
function selectPdfConfig(templateUri, rendered, webview = null, { content = true } = {}) {
    let css = null;
    if (content) {
        try {
            css = templateUri ? readCssForFrames(templateUri, webview) : [];
        } catch (err) {
            css = [];
        }
    }
    // A template's own definition.json sets its page in Reporter, over the
    // workspace settings. The settings go too, for the page settings panel to
    // try others against.
    const found = templateDefinition(templateUri);
    const definition = found && !found.error ? found : null;
    const settings = Object.assign({}, readSelectPdfSettings(), definition ? definition.settings : {});
    return {
        geometry: pageGeometry(settings),
        settings,
        definition: definition
            ? { file: 'definition.json', controls: DEFINITION_SETTINGS, defaulted: definition.defaulted.map(name => ({ band: name, height: SELECTPDF_BAND_HEIGHT[name] })) }
            : null,
        definitionError: found && found.error ? found.error : null,
        // Where it was looked for, for the panel to say when there's none.
        definitionPath: templateUri ? path.join(path.dirname(templateUri), 'definition.json') : null,
        css,
        html: content ? rendered || '' : null
    };
}

// The page a template's definition.json sets (see definitionPageSettings), with
// the file's path; { file, error } when there is one but it can't be read, so
// the preview can say so rather than quietly page on the workspace settings;
// or null when there is none.
function templateDefinition(templateUri) {
    if (!templateUri) return null;
    const file = path.join(path.dirname(templateUri), 'definition.json');
    let text;
    try {
        text = require('fs').readFileSync(file, 'utf8');
    } catch (err) {
        return null;
    }
    const read = readDefinition(text);
    if (read.error) return { file, error: `definition.json can't be read (${read.error}), so this template is paged on the workspace's page settings, not its own` };
    return Object.assign({ file }, definitionPageSettings(read.value));
}

// What the CSS inspector needs (see webview/css-inspector.js), or null when the
// setting is off: the stylesheets the page links, in the order it links them.
function inspectConfig(templateUri) {
    if (vscode.workspace.getConfiguration('reporterLiquidPreview').get('inspectOnHover') !== true) return null;
    try {
        return { sheets: readCssForFrames(templateUri, null) };
    } catch (err) {
        return { sheets: [] };
    }
}

// JSON that can sit inside a <script> element: no "</script>" can end it early.
function scriptSafeJson(value) {
    return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// The HTML Preview's own UI: a toolbar with a source toggle and a hidden
// panel with the document's underlying HTML — the same render currently in
// view, so it reflects the selected data and field values. Kept separate from
// the rendered document itself (see buildPreviewHtml).
// The source is formatted and highlighted only with `source` (the HTML source
// tab is showing): it runs to a node per token, many times the page's own, so
// it is otherwise left empty and filled in when the tab is chosen. It goes in
// blocks of lines (see highlightHtmlInBlocks), for Chromium to lay out.
function buildHtmlPreviewChrome(rendered, selectPdf = null, { answered = 0, source = true, templateName = '', inspect = null } = {}) {
    // The views are tabs: the document as it is filled in, the PDF it becomes
    // (when there are page settings to page it by) and the HTML behind it.
    const tab = (id, label, title, checked = false) =>
        `<label class="lp-tab" title="${title}"><input type="radio" name="lp-view" id="${id}"${checked ? ' checked' : ''}>${label}</label>`;
    const tabs = `<span class="lp-tabs" role="radiogroup" aria-label="View">`
        + tab('lp-view-edit', 'Edit', 'The document as it is filled in. Tick, choose or type in its fields and the document follows, fields.&lt;name&gt; included.', true)
        + (selectPdf ? tab('lp-selectpdf', 'PDF preview', `The document as it is read, with the answers applied, on the pages SelectPdf will make: laid out ${selectPdf.geometry.webPageWidth}px wide, scaled onto the page and split where Chromium would split it. The page comes from the reporterLiquidPreview.selectPdf settings.`) : '')
        + tab('lp-show-source', 'HTML source', 'The HTML behind the Edit tab.')
        + `</span>`;
    const reset = answered
        ? `<button type="button" class="lp-action lp-reset" data-lp-action="resetFields" title="Go back to the answers in the data file">Reset ${pluralize(answered, 'answer')}</button>`
        : '';
    const pages = selectPdf
        ? `<span class="lp-pages-status"><span id="lp-selectpdf-geometry">${escapeHtml(describeGeometry(selectPdf.geometry) + (selectPdf.definition ? ' \u00b7 page from definition.json' : selectPdf.definitionError ? ' \u00b7 definition.json can\u2019t be read' : ''))}</span> <span id="lp-selectpdf-pages"></span></span>`
            + `<button type="button" class="lp-action lp-pages-tune" data-lp-local="tune-pages" title="Try other page settings here, to match a PDF from production, and save them when they do">Page settings&hellip;</button>`
            + `<script type="application/json" id="lp-selectpdf-config">${scriptSafeJson(selectPdf)}</script>`
        : '';
    // Like the developer tools' element picker: see webview/source-picker.js.
    const pick = `<button type="button" class="lp-action lp-pick" data-lp-local="pick-source" data-template="${escapeHtml(templateName)}" aria-pressed="false" title="Go to template: point at part of the page and click to go to the line in the template that made it. Escape stops.">&#8982; Go to template</button>`;
    const toolbar = `<div class="lp-toolbar">${tabs}${reset}${pages}${pick}`
        + `<button type="button" class="lp-action" data-lp-local="build-test" title="Build a test by clicking the parts of this page that should stay the way they are">Create test&hellip;</button></div>`
        + (inspect ? `<script type="application/json" id="lp-inspect-config">${scriptSafeJson(inspect)}</script>` : '');
    const sourcePanel = `<div class="lp-source">
<div class="lp-source-hint">The HTML behind the Edit tab, as rendered with the current data and answers.</div>
<pre>${source ? highlightHtmlInBlocks(formatHtml(rendered)) : ''}</pre>
</div>`;
    return toolbar + sourcePanel;
}

function findCssPaths(templateUri) {
    const fs = require('fs');
    let cssPaths = [];

    // CSS files at workspace root(s)
    for (let folder of (vscode.workspace.workspaceFolders || [])) {
        let rootCss = path.join(folder.uri.fsPath, 'universal.css');
        if (fs.existsSync(rootCss)) {
            cssPaths.push(rootCss);
        }
    }

    // CSS files in a 'css/' folder alongside the template
    if (templateUri) {
        let templateDir = path.dirname(templateUri);
        let cssDir = path.join(templateDir, 'css');
        if (fs.existsSync(cssDir) && fs.statSync(cssDir).isDirectory()) {
            for (let file of fs.readdirSync(cssDir)) {
                if (file.endsWith('.css')) {
                    cssPaths.push(path.join(cssDir, file));
                }
            }
        }
    }

    return cssPaths;
}

// `version`, when given, goes on each link so a changed file is fetched again
// rather than taken from the page's cache.
function buildCssLinks(templateUri, webview, version = null) {
    return findCssPaths(templateUri)
        .map(p => {
            let uri = webview.asWebviewUri(vscode.Uri.file(p));
            return `<link rel="stylesheet" data-lp-css href="${uri}${version ? '?v=' + version : ''}">`;
        })
        .join('\n');
}

// Whether `cssFile` is (or, if it was just added or removed, would be) one of
// the stylesheets findCssPaths gives the template.
function usesCssFile(templateUri, cssFile) {
    if (path.basename(cssFile) === 'universal.css') {
        return (vscode.workspace.workspaceFolders || []).some(folder => path.dirname(cssFile) === folder.uri.fsPath);
    }
    return !!templateUri && path.dirname(cssFile) === path.join(path.dirname(templateUri), 'css');
}

// A stylesheet's text, read again only when the file has changed: the
// SelectPdf pages view is handed the styles on every render.
const _cssTextCache = new Map();
function readCssFile(file) {
    const fs = require('fs');
    const stat = fs.statSync(file);
    const cached = _cssTextCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.text;
    const text = fs.readFileSync(file, 'utf8');
    _cssTextCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text });
    return text;
}

// CSS from `file` with its relative url(...)s and @imports pointed at the
// files themselves. Inlined into a <style>, a relative address would be read
// against the page instead of the stylesheet, and a font or image would go
// missing where the linked stylesheet finds it.
function rebaseCssUrls(css, file, webview) {
    const dir = path.dirname(file);
    const rebase = address => {
        if (!address || /^([a-z][a-z0-9+.-]*:|\/|#)/i.test(address)) return address;
        const [, name, suffix] = /^([^?#]*)(.*)$/.exec(address);
        let decoded = name;
        try { decoded = decodeURIComponent(name); } catch (err) { /* use it as written */ }
        return webview.asWebviewUri(vscode.Uri.file(path.resolve(dir, decoded))) + suffix;
    };
    return css
        .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/gi, (all, a, b, c) => `url("${rebase((a || b || c || '').trim())}")`)
        .replace(/(@import\s+)(?:"([^"]*)"|'([^']*)')/gi, (all, start, a, b) => `${start}"${rebase(a || b || '')}"`);
}

// The stylesheets as [{ name, css }], in the order they're linked, for the
// SelectPdf pages view's frames, which take them inline (see selectPdfConfig).
function readCssForFrames(templateUri, webview) {
    return findCssPaths(templateUri)
        .map(p => {
            const text = readCssFile(p);
            return { name: path.basename(p), css: webview ? rebaseCssUrls(text, p, webview) : text };
        });
}

// Concatenated contents of the workspace/template CSS files, for inlining into
// a standalone document.
function readCssContents(templateUri) {
    const fs = require('fs');
    return findCssPaths(templateUri)
        .map(p => `/* ${path.basename(p)} */\n${fs.readFileSync(p, 'utf8')}`)
        .join('\n');
}

// Collapse identical repeats into a single row with a count. A warning raised
// by a filter inside a loop fires once per iteration, and fifty copies of the
// same line push everything else out of a pane 200px tall.
function dedupeDiagnostics(diagnostics) {
    const byKey = new Map();
    for (const item of diagnostics) {
        const key = JSON.stringify([item.severity, item.title, item.message, item.file, item.line, item.col]);
        const existing = byKey.get(key);
        if (existing) existing.count++;
        else byKey.set(key, Object.assign({ count: 1 }, item));
    }
    return Array.from(byKey.values());
}

// The pane pinned to the bottom of the preview. Errors first, then warnings,
// each row carrying the position it came from as a button: the webview posts
// the position back and the extension opens the file there (see
// wirePreviewMessages).
function buildErrorPaneHtml(diagnostics) {
    if (!diagnostics || diagnostics.length === 0) return '';
    const rows = dedupeDiagnostics(diagnostics);
    const errors = rows.filter(d => d.severity !== 'warning');
    const warnings = rows.filter(d => d.severity === 'warning');

    const counts = [];
    if (errors.length) counts.push(pluralize(errors.length, 'error'));
    if (warnings.length) counts.push(pluralize(warnings.length, 'warning'));

    return `
<div id="error-pane">
  <div class="diag-head">
    <span class="diag-head-title">${joinWithAnd(counts)}</span>
    <label class="diag-collapse"><input type="checkbox" id="lp-hide-problems"> Hide</label>
  </div>
  <div class="diag-list">
${errors.concat(warnings).map(buildDiagnosticHtml).join('\n')}
  </div>
</div>`;
}

function buildDiagnosticHtml(item) {
    const icon = item.severity === 'warning' ? '&#9432;' : '&#9888;';
    const count = item.count > 1 ? `<span class="diag-count">&times;${item.count}</span>` : '';
    const snippet = item.snippet ? `<div class="diag-snippet">${escapeHtml(item.snippet)}</div>` : '';
    return `<div class="diag diag-${item.severity}">
  <div class="diag-line"><span class="diag-title">${icon} ${escapeHtml(item.title)}</span>${buildDiagnosticLocationHtml(item)}${count}</div>
  <pre class="diag-message">${escapeHtml(item.message)}</pre>
  ${snippet}
</div>`;
}

// The clickable position. Without a line there is nowhere to jump to, so what
// we do know is rendered as plain text rather than as a button that would do
// nothing when pressed.
function buildDiagnosticLocationHtml(item) {
    const name = item.file ? path.basename(item.file) : '';
    if (!item.line) return name ? `<span class="diag-where">${escapeHtml(name)}</span>` : '';
    const label = `${name ? name + ':' : 'line '}${item.line}:${item.col || 1}`;
    if (!item.file) return `<span class="diag-where">${escapeHtml(label)}</span>`;
    return `<button type="button" class="diag-where diag-goto"`
        + ` data-diag-file="${escapeHtml(item.file)}"`
        + ` data-diag-line="${item.line}" data-diag-col="${item.col || 1}"`
        + ` title="Go to line ${item.line} in ${escapeHtml(name)}">${escapeHtml(label)}</button>`;
}

// The Problems panel mirror of the pane, so the same positions show up as
// squiggles in the editor. Rows are held per preview — closing one preview must
// not wipe another's — and the whole collection is rebuilt on every change,
// because a DiagnosticCollection is keyed by file rather than by contributor.
let _diagnosticCollection = null;
const _previewDiagnostics = new Map();

function publishDiagnostics(preview, diagnostics) {
    _previewDiagnostics.set(preview.id, diagnostics.filter(d => d.file && d.line));
    republishDiagnostics();
}

function clearPreviewDiagnostics(preview) {
    _previewDiagnostics.delete(preview.id);
    republishDiagnostics();
}

function republishDiagnostics() {
    if (!_diagnosticCollection) return;
    const all = [];
    for (const diagnostics of _previewDiagnostics.values()) all.push(...diagnostics);

    const byFile = new Map();
    for (const item of dedupeDiagnostics(all)) {
        if (!byFile.has(item.file)) byFile.set(item.file, []);
        byFile.get(item.file).push(toVsCodeDiagnostic(item));
    }

    _diagnosticCollection.clear();
    for (const [file, items] of byFile) {
        _diagnosticCollection.set(vscode.Uri.file(file), items);
    }
}

// Underline the construct itself rather than a single character, so the
// squiggle covers the tag that went wrong. VS Code clamps a range that runs
// past the end of the line, which is what happens when the original spanned
// several lines and the snippet collapsed it onto one.
function toVsCodeDiagnostic(item) {
    const line = Math.max(0, item.line - 1);
    const col = Math.max(0, (item.col || 1) - 1);
    const range = new vscode.Range(line, col, line, col + Math.max(1, item.snippet.length));
    const severity = item.severity === 'warning'
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error;
    const result = new vscode.Diagnostic(range, `${item.title}: ${item.message}`, severity);
    result.source = 'Reporter Liquid Preview';
    return result;
}

// Listen for the position a reader clicked in the problems pane and open it.
// `actions` maps an action the webview posts to what it does, and is handed
// the whole message — the HTML preview's test builder posts the test it built.
function wirePreviewMessages(panel, actions = {}) {
    panel.webview.onDidReceiveMessage(message => {
        if (message && message.type === 'reveal' && message.file) {
            revealInEditor(message.file, message.line, message.col);
        } else if (message && message.type === 'action' && typeof actions[message.action] === 'function') {
            actions[message.action](message);
        }
    });
}

// Show `file` with the caret at the given 1-based line and column. An editor
// already showing the file keeps its column, so clicking a problem does not
// shuffle the reader's layout around; otherwise the file opens in the first
// column rather than on top of the preview.
async function revealInEditor(file, line, col) {
    try {
        const document = await vscode.workspace.openTextDocument(file);
        const visible = vscode.window.visibleTextEditors
            .filter(editor => editor.document && editor.document.uri.fsPath === document.uri.fsPath)[0];
        const editor = await vscode.window.showTextDocument(document, {
            viewColumn: visible ? visible.viewColumn : vscode.ViewColumn.One,
            preview: false
        });
        const position = new vscode.Position(Math.max(0, (line || 1) - 1), Math.max(0, (col || 1) - 1));
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch (err) {
        vscode.window.showErrorMessage(`Reporter Liquid Preview: could not open ${file} (${err.message})`);
    }
}

// Full webview document. chrome (the extension's own UI, including the error
// pane) and rendered (the template's output) live in separate containers,
// with chrome first: nothing that precedes the template content in the parse
// can be damaged by its malformed HTML, and content escaping #lp-rendered-root
// only ever spills into following siblings, which the source-view CSS hides
// along with the container itself.
//
// The document is set once per panel; later renders are posted as 'update'
// messages and patched into the two containers by the script below, so a live
// edit doesn't reload the document — scroll position and toggle checkboxes
// survive it. Patching each container separately via innerHTML also uses
// fragment parsing, which cannot leak content outside its container.
//
// Only the extension's own scripts run: the Content-Security-Policy allows
// scripts carrying this document's nonce and nothing else, so a <script> or an
// onclick in the template's output (or in the data it prints) is inert. That
// is the same on the first load as after an update (innerHTML never runs
// scripts), and it holds in the SelectPdf pages view's frames too, which
// inherit the policy. Such a script would otherwise run with the preview's
// own access: the workspace's files and the messages the extension acts on.
function buildPreviewHtml(cssLinks, chrome, rendered, extraStyles = '', builder = null, { pages = false, cspSource = '' } = {}) {
    const nonce = require('crypto').randomBytes(16).toString('base64');
    const csp = [
        `default-src 'none'`,
        `img-src ${cspSource} https: data:`,
        `media-src ${cspSource} https: data:`,
        `font-src ${cspSource} https: data:`,
        `style-src ${cspSource} https: 'unsafe-inline'`,
        `script-src 'nonce-${nonce}'`
    ].join('; ');
    // The test builder's panel is a sibling placed before the chrome, so no
    // template markup can swallow it; its styles travel as inert text and are
    // applied inside its shadow root. The overlays that mark what is hovered
    // and picked are the only builder styles in the document itself.
    const builderHost = builder
        ? `<aside id="lp-builder" hidden data-default-name="${escapeHtml(builder.defaultName || '')}"${builder.edit ? ` data-edit="${escapeHtml(JSON.stringify(builder.edit))}"` : ''}></aside>
<script type="text/plain" id="lp-builder-styles">${BUILDER_STYLES}</script>`
        : '';
    const builderStyles = builder
        ? `
  body.lp-building { margin-right: 340px; }
  body.lp-building #lp-rendered-root { cursor: crosshair; }
  #lp-builder-hover, #lp-builder-pick { position: absolute; pointer-events: none; z-index: 9998; border-radius: 3px; }
  #lp-builder-hover { outline: 2px dashed #0078d4; background: rgba(0, 120, 212, 0.06); }
  #lp-builder-pick { outline: 2px solid #0078d4; background: rgba(0, 120, 212, 0.12); }
  .lp-builder-group { position: absolute; pointer-events: none; z-index: 9997; border-radius: 3px; outline: 2px solid #d18616; background: rgba(209, 134, 22, 0.12); }
  @media (max-width: 700px) { body.lp-building { margin-right: 0; padding-bottom: 56vh; } }`
        : '';
    return `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  body { background-color: white; color: black; margin: 0; padding: 8px; box-sizing: border-box; }
  body:has(#error-pane) { padding-bottom: 230px; }
  /* Collapsing the pane frees the space it was reserving. Same specificity as
     the rule above, so it has to come after it to win. */
  body:has(#lp-hide-problems:checked) { padding-bottom: 46px; }
  h1, h2, h3, h4, h5, h6 { color: black; }
  #error-pane { position: fixed; bottom: 0; left: 0; right: 0; display: flex; flex-direction: column; max-height: 220px; background: #1e1a10; border-top: 2px solid #f14c4c; font-family: sans-serif; z-index: 9999; }
  #error-pane:has(#lp-hide-problems:checked) .diag-list { display: none; }
  .diag-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 12px; }
  .diag-head-title { font-size: 12px; font-weight: bold; color: #e8d9b0; }
  .diag-collapse { display: flex; align-items: center; gap: 4px; font-size: 11px; color: #b9ad8e; cursor: pointer; }
  .diag-list { overflow-y: auto; padding: 0 12px 8px 12px; }
  .diag { margin-bottom: 8px; }
  .diag:last-child { margin-bottom: 0; }
  .diag-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px; margin-bottom: 2px; }
  .diag-title { font-size: 12px; font-weight: bold; color: #f14c4c; }
  .diag-warning .diag-title { color: #cca700; }
  .diag-count { font-size: 11px; color: #1e1a10; background: #b9ad8e; border-radius: 8px; padding: 0 6px; }
  .diag-where { font-family: monospace; font-size: 11px; color: #9cdcfe; background: transparent; border: 1px solid #4a4130; border-radius: 4px; padding: 0 5px; }
  button.diag-goto { cursor: pointer; }
  button.diag-goto:hover, button.diag-goto:focus { background: #2d2718; color: #cfe9ff; outline: none; }
  #error-pane pre.diag-message { margin: 0; font-family: monospace; font-size: 11px; color: #d4d4d4; white-space: pre-wrap; word-break: break-word; }
  .diag-snippet { margin-top: 3px; padding-left: 6px; border-left: 2px solid #4a4130; font-family: monospace; font-size: 11px; color: #b9ad8e; white-space: pre-wrap; word-break: break-word; }${extraStyles}${builderStyles}${pages ? '\n' + PAGES_STYLES : ''}
</style>
${cssLinks}
</head>
<body>
${builderHost}
<div id="lp-chrome">
${chrome}
</div>
<div id="lp-rendered-root">
${rendered}
</div>
${pages ? '<div id="lp-pages"></div>' : ''}
<script nonce="${nonce}">
    // A snippet to scroll the HTML source to once it arrives: the extension
    // only sends the source while its tab is showing (see setPreviewView).
    let pendingSourceSnippet = null;
    window.addEventListener('message', event => {
        const msg = event.data;
        // A stylesheet changed on disk: link them again (see the CSS watcher).
        if (msg && msg.type === 'css') {
            document.querySelectorAll('link[data-lp-css]').forEach(link => link.remove());
            document.head.insertAdjacentHTML('beforeend', msg.links);
            return;
        }
        if (!msg || msg.type !== 'update') return;
        const toggles = {};
        for (const input of document.querySelectorAll('.lp-toggle input[id], .lp-tab input[id], #error-pane input[id]')) {
            toggles[input.id] = input.checked;
        }
        const legend = document.querySelector('.lp-legend');
        const legendOpen = legend ? legend.open : null;
        const openNotes = [...document.querySelectorAll('details.sp-notes')].map(d => d.open);
        const x = window.scrollX, y = window.scrollY;
        // The field just answered keeps the focus, so Tab carries on from it.
        const active = document.activeElement;
        const focusId = active && active.id && document.getElementById('lp-rendered-root').contains(active) ? active.id : null;
        document.getElementById('lp-chrome').innerHTML = msg.chrome;
        document.getElementById('lp-rendered-root').innerHTML = msg.rendered;
        const refocus = focusId && document.getElementById(focusId);
        if (refocus && document.getElementById('lp-rendered-root').contains(refocus)) refocus.focus({ preventScroll: true });
        for (const id in toggles) {
            const input = document.getElementById(id);
            if (input) input.checked = toggles[id];
        }
        document.querySelectorAll('details.sp-notes').forEach((d, i) => { if (openNotes[i]) d.open = true; });
        const newLegend = document.querySelector('.lp-legend');
        if (newLegend && legendOpen !== null) newLegend.open = legendOpen;
        window.scrollTo(x, y);
        const pre = document.querySelector('.lp-source pre');
        if (pendingSourceSnippet !== null && pre && pre.textContent) {
            const snippet = pendingSourceSnippet;
            pendingSourceSnippet = null;
            scrollSourceToSnippet(snippet);
        }
    });

    // ---- Jump to the source of a problem ----
    // Clicking a position in the problems pane asks the extension to open that
    // file at that line (see wirePreviewMessages). The listener is delegated so
    // it survives the content patch above, and no-ops outside VS Code, where
    // there is no extension to post to.
    const vscodeApi = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
    // Shared with the test builder: a webview may acquire the API only once.
    window.__rlpVsCodeApi = vscodeApi;
    document.addEventListener('click', event => {
        const action = event.target && event.target.closest && event.target.closest('[data-lp-action]');
        if (action && vscodeApi) {
            vscodeApi.postMessage({ type: 'action', action: action.getAttribute('data-lp-action') });
            return;
        }
        const button = event.target && event.target.closest && event.target.closest('.diag-goto');
        if (!button || !vscodeApi) return;
        vscodeApi.postMessage({
            type: 'reveal',
            file: button.getAttribute('data-diag-file'),
            line: Number(button.getAttribute('data-diag-line')),
            col: Number(button.getAttribute('data-diag-col'))
        });
    });

    // ---- Answering the template's fields, and edit mode ----
    // Ticking an optional, choosing an option or typing in an editor (the
    // controls the field tags render carry data-editor-id) is posted to the
    // extension, which renders again with the answer. A text box posts when
    // it is left or Enter is pressed, so typing isn't interrupted.
    document.addEventListener('change', event => {
        const input = event.target;
        if (!input || !vscodeApi || !input.getAttribute) return;
        const root = document.getElementById('lp-rendered-root');
        const name = input.getAttribute('data-editor-id');
        if (!name || !root || !root.contains(input)) return;
        const value = input.type === 'checkbox' ? String(input.checked) : input.value;
        vscodeApi.postMessage({ type: 'action', action: 'setField', name, value });
    });

    // ---- Which tab is showing ----
    // Told to the extension, which only builds what the tab showing needs:
    // the PDF preview's document and the HTML source are filled in when their
    // tab is chosen (see setPreviewView).
    // (The third tab is the PDF preview's, named here only by elimination: the
    // template spec shares this script and has no PDF preview.)
    document.addEventListener('change', event => {
        const input = event.target;
        if (!input || input.name !== 'lp-view' || !input.checked || !vscodeApi) return;
        const view = input.id === 'lp-view-edit' ? 'edit' : input.id === 'lp-show-source' ? 'source' : 'pdf';
        vscodeApi.postMessage({ type: 'action', action: 'setView', view });
    });

    // ---- Scroll sync between the rendered view and the HTML source view ----
    // On toggle, anchor on the text at the top of the viewport in the view
    // being left and scroll the view being entered to that same text. If the
    // anchor can't be found (e.g. entity differences), the scroll is left
    // alone rather than jumping to the top.

    const sourcePre = () => document.querySelector('.lp-source pre');
    const toolbarBottom = () => {
        const bar = document.querySelector('.lp-toolbar');
        return bar ? bar.getBoundingClientRect().bottom : 0;
    };

    const escapeRegex = s => s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
    // Whitespace-tolerant matcher from the first few words of a snippet.
    const snippetRegex = snippet => {
        const words = String(snippet).trim().split(/\\s+/).slice(0, 8);
        return words.length ? new RegExp(words.map(escapeRegex).join('\\\\s+')) : null;
    };

    // First meaningful text currently visible in the rendered view.
    function renderedTopSnippet() {
        const root = document.getElementById('lp-rendered-root');
        const limit = toolbarBottom() + 4;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
            if (!node.textContent.trim()) continue;
            const el = node.parentElement;
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.height > 0 && r.bottom > limit) return node.textContent.trim().slice(0, 80);
        }
        return '';
    }

    // A Range covering [start, start+1) of a container's concatenated text.
    function rangeAtOffset(container, start) {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        let node, pos = 0;
        while ((node = walker.nextNode())) {
            const next = pos + node.length;
            if (start < next) {
                const range = document.createRange();
                range.setStart(node, start - pos);
                range.setEnd(node, Math.min(start - pos + 1, node.length));
                return range;
            }
            pos = next;
        }
        return null;
    }

    function scrollSourceToSnippet(snippet) {
        const pre = sourcePre();
        const re = snippet && snippetRegex(snippet);
        if (!pre || !re) return;
        const m = re.exec(pre.textContent);
        if (!m) return;
        const range = rangeAtOffset(pre, m.index);
        if (!range) return;
        const rect = range.getBoundingClientRect();
        window.scrollTo(0, Math.max(0, window.scrollY + rect.top - toolbarBottom() - 16));
    }

    // Plain-text snippet (tag markup skipped) at the top of the source view.
    function sourceTopSnippet() {
        const pre = sourcePre();
        if (!pre) return '';
        const text = pre.textContent;
        let offset = 0;
        const caret = document.caretRangeFromPoint ? document.caretRangeFromPoint(24, toolbarBottom() + 12) : null;
        if (caret && pre.contains(caret.startContainer)) {
            const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode()) && node !== caret.startContainer) offset += node.length;
            offset += caret.startOffset;
        }
        // If the offset lands inside a tag, skip to the end of that tag.
        const nextLt = text.indexOf('<', offset), nextGt = text.indexOf('>', offset);
        let i = (nextGt !== -1 && (nextLt === -1 || nextGt < nextLt)) ? nextGt + 1 : offset;
        let out = '', inTag = false;
        while (i < text.length && out.length < 60) {
            const c = text[i++];
            if (c === '<') inTag = true;
            else if (c === '>') inTag = false;
            else if (!inTag) out += c;
        }
        return out;
    }

    function scrollRenderedToSnippet(snippet) {
        const root = document.getElementById('lp-rendered-root');
        const re = snippet && snippetRegex(snippet);
        if (!root || !re) return;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes = [];
        let node, buf = '';
        while ((node = walker.nextNode())) {
            nodes.push({ start: buf.length, node });
            // Separate nodes with a newline: adjacent block elements have no
            // whitespace between their text nodes, but the source does, and
            // the whitespace-tolerant regex absorbs the extra separator.
            buf += node.textContent + '\\n';
        }
        const m = re.exec(buf);
        if (!m) return;
        let target = null;
        for (const entry of nodes) {
            if (entry.start <= m.index) target = entry.node; else break;
        }
        const el = target && target.parentElement;
        if (!el) return;
        window.scrollTo(0, Math.max(0, window.scrollY + el.getBoundingClientRect().top - toolbarBottom() - 16));
    }

    // Delegated so the listener survives content patches. Going between the
    // Edit and HTML source tabs, the tab being left is selected again briefly
    // to measure it — this happens within a single frame, so nothing visibly
    // flickers. (A radio button only says when it is chosen, so the tab that
    // was showing is remembered.)
    let showing = 'lp-view-edit';
    document.addEventListener('change', event => {
        const input = event.target;
        if (!input || input.name !== 'lp-view' || !input.checked) return;
        const from = showing;
        showing = input.id;
        const edit = document.getElementById('lp-view-edit');
        const source = document.getElementById('lp-show-source');
        if (!edit || !source) return;
        if (input === source && from === edit.id) {
            edit.checked = true;
            const snippet = renderedTopSnippet();
            source.checked = true;
            const pre = sourcePre();
            // Not here yet: scrolled to when the extension sends it.
            if (pre && pre.textContent) scrollSourceToSnippet(snippet);
            else pendingSourceSnippet = snippet;
        } else if (input === edit && from === source.id) {
            source.checked = true;
            const snippet = sourceTopSnippet();
            edit.checked = true;
            scrollRenderedToSnippet(snippet);
        }
    });
</script>
${builder ? `<script nonce="${nonce}">${BUILDER_SCRIPT}</script>` : ''}
${pages ? `<script nonce="${nonce}">${PICKER_SCRIPT}</script>` : ''}
${pages ? `<script nonce="${nonce}">${INSPECTOR_SCRIPT}</script>` : ''}
${pages ? `<script nonce="${nonce}">${PAGE_GEOMETRY_SCRIPT}${PAGES_SCRIPT}</script>` : ''}
</body>
</html>`;
}

function createNewPreview(document) {
    let id = Date.now();
    let preview = {
        id: id,
        uri: function () {
            let templateFile = this.templateUri && path.basename(this.templateUri);
            let dataFile = this.dataUri && path.basename(this.dataUri);
            let dataFileString = dataFile ? dataFile + ' + ' : '';
            let previewFile = 'Preview ' + dataFileString + templateFile + '?id=' + id;

            return vscode.Uri.parse('reporter-liquid-preview:' + previewFile);
        },
        templateUri: document.fileName,
        templateDirty: true,
        template: [],
        dataUri: null,
        dataDirty: false,
        data: {},
        lastRenderedHtml: ''
    };
    return preview;
}

function getDocumentPreviews(previewContentProvider, document) {
    let documentPreviews = [];
    for (let previewId in previewContentProvider.previews) {
        let preview = previewContentProvider.previews[previewId];

        let isData = preview.dataUri === document.fileName;
        let isTemplate = preview.templateUri === document.fileName;

        if (isData || isTemplate) {
            documentPreviews.push({
                preview,
                isData,
                isTemplate
            });
        }
    }
    return documentPreviews;
}

async function updatePreviewDataFile(preview) {
    const picked = await pickDataFiles(preview.templateUri, { placeHolder: 'Choose a file to use as fake data for your template.' });
    if (picked) {
        preview.dataUri = picked.value;
        preview.dataDirty = true;
    }
}

// The data files that can be offered for a template: every .json in the
// workspace that could be data, narrowed by the dataFolders setting (where
// data lives) and, for a template with a dataLinks entry, the files that entry
// names. { all, linked, ... } with each file as { fsPath, rel }, rel being its
// path from its workspace folder.
async function findDataFiles(templateFile) {
    const settings = vscode.workspace.getConfiguration('reporterLiquidPreview');
    const folders = settings.get('dataFolders', []);
    const links = settings.get('dataLinks', []);
    const relative = file => slashes(vscode.workspace.asRelativePath ? vscode.workspace.asRelativePath(file, false) : file);
    const uris = await vscode.workspace.findFiles('**/*.json', '**/node_modules/**');
    const files = uris.map(u => ({ fsPath: u.fsPath, rel: relative(u.fsPath) })).sort((a, b) => a.rel.localeCompare(b.rel));
    const found = dataFiles.dataFor(relative(templateFile), files.map(f => f.rel), { folders, links });
    const byRel = new Map(files.map(f => [f.rel, f]));
    return {
        all: found.all.map(rel => byRel.get(rel)),
        linked: found.linked.map(rel => byRel.get(rel)),
        linkPatterns: found.linkPatterns,
        folders: dataFiles.strings(folders)
    };
}

function slashes(file) {
    return String(file).replace(/\\/g, '/');
}

// Pick data for `templateFile`: { label, description, value } for one file, or
// the picks for several with `many`. A template that has a dataLinks entry is
// offered the files it names, and a way to see all of them: a pattern that's a
// letter out would otherwise hide the file you want with nothing to say why.
async function pickDataFiles(templateFile, { many = false, placeHolder, nothing = 'No .json data files found in the workspace.' } = {}) {
    const found = await findDataFiles(templateFile);
    if (!found.all.length) {
        if (!found.folders.length) {
            vscode.window.showWarningMessage(nothing);
            return null;
        }
        const choice = await vscode.window.showWarningMessage(
            `No .json data files found in the folders set in reporterLiquidPreview.dataFolders (${found.folders.join(', ')}). Check the setting.`,
            'Open setting'
        );
        if (choice === 'Open setting') await vscode.commands.executeCommand('workbench.action.openSettings', 'reporterLiquidPreview.dataFolders');
        return null;
    }
    const item = (file, picked) => ({ label: path.basename(file.fsPath), description: file.rel, value: file.fsPath, picked });
    const name = path.basename(templateFile || '');
    let showAll = !found.linked.length;
    let carried = new Set();
    for (;;) {
        const items = (showAll ? found.all : found.linked).map(f => item(f, carried.has(f.fsPath)));
        if (!showAll) items.push({ label: `$(list-flat) Show all ${found.all.length} data files\u2026`, description: 'not just those linked to this template', alwaysShow: true, showAll: true });
        const hint = showAll && found.linkPatterns.length && !found.linked.length
            ? `No file matches the dataLinks for ${name} (${found.linkPatterns.join(', ')}), so all are shown. ${placeHolder || ''}`
            : !showAll ? `Data files linked to ${name} (${found.linkPatterns.join(', ')}). ${placeHolder || ''}` : placeHolder;
        const picked = await vscode.window.showQuickPick(items, { canPickMany: many, placeHolder: hint });
        if (!picked) return null;
        const chosen = many ? picked : [picked];
        if (chosen.some(p => p.showAll)) {
            // Look again at every file, with what was already ticked still ticked.
            showAll = true;
            carried = new Set(chosen.filter(p => !p.showAll).map(p => p.value));
            continue;
        }
        return many ? chosen : chosen[0];
    }
}

// ---- Template tests ---------------------------------------------------------
//
// *.liquidtest.json suites render templates against known data and check the
// output (see template-tests.js, which does the work and builds the report).
// This part connects them to the editor: commands to run them and open the
// report, and — on VS Code 1.59 or newer, which added the Testing API — the
// suites and their cases in the Test Explorer, with a diff view for a case
// whose output changed. Older editors still get the commands and the report.

// The most recent run, whichever way it was started, and the panel showing it.
let _lastTestReport = null;
let _testReportPanel = null;

// Read a file the way the preview does: through VS Code, so unsaved edits to a
// template, data file or expected output count.
async function readWorkspaceText(file) {
    const document = await vscode.workspace.openTextDocument(file);
    return document.getText();
}

const templateTestDeps = { readText: readWorkspaceText, render: renderForTest, format: formatHtml };

async function discoverSuiteFiles() {
    const uris = await vscode.workspace.findFiles(templateTests.SUITE_GLOB, '**/node_modules/**');
    return uris.map(uri => uri.fsPath).sort();
}

async function loadSuite(file) {
    try {
        return templateTests.parseSuite(await readWorkspaceText(file), file);
    } catch (err) {
        return { file, error: `Cannot read the suite: ${err.message}`, cases: [] };
    }
}

// Run template tests and record the report. `selection` lists the suites to
// run, each with the case names to limit it to (null for every case); without
// one, every suite in the workspace runs. The selection is kept on the report
// so Re-run repeats exactly the same run.
async function runTemplateTests({ selection = null, isCancelled = () => false, onStart, onResult, onSuite } = {}) {
    const startedAt = Date.now();
    const chosen = selection || (await discoverSuiteFiles()).map(file => ({ file, only: null }));
    const suites = [];
    for (const { file, only } of chosen) {
        if (isCancelled()) break;
        const suite = await loadSuite(file);
        if (onSuite) onSuite(suite);
        suites.push(await templateTests.runSuite(suite, templateTestDeps, { only, isCancelled, onStart, onResult }));
    }
    const report = { startedAt, durationMs: Date.now() - startedAt, suites, selection: chosen };
    _lastTestReport = report;
    if (_testReportPanel) _testReportPanel.webview.html = buildTestReportDocument(report);
    return report;
}

function relativePath(file) {
    return vscode.workspace.asRelativePath ? vscode.workspace.asRelativePath(file) : file;
}

function buildTestReportDocument(report) {
    return templateTests.buildReportHtml(report, { interactive: true, relative: relativePath });
}

// Open the report panel on `report`, or bring it forward if it is already open.
function showTestReport(report) {
    if (_testReportPanel) {
        _testReportPanel.webview.html = buildTestReportDocument(report);
        _testReportPanel.reveal(undefined, true);
        return _testReportPanel;
    }
    const panel = vscode.window.createWebviewPanel(
        'reporterLiquidTestReport',
        'Liquid Test Report',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true, localResourceRoots: [] }
    );
    panel.webview.html = buildTestReportDocument(report);
    panel.webview.onDidReceiveMessage(message => handleTestReportMessage(message));
    panel.onDidDispose(() => { _testReportPanel = null; });
    _testReportPanel = panel;
    return panel;
}

async function handleTestReportMessage(message) {
    if (!message) return;
    if (message.type === 'reveal' && message.file) {
        await revealInEditor(message.file, message.line, message.col);
    } else if (message.type === 'rerun') {
        await runTemplateTestsWithProgress(_lastTestReport && _lastTestReport.selection);
    } else if (message.type === 'save' && _lastTestReport) {
        await saveTestReport(_lastTestReport);
    } else if (message.type === 'accept' && _lastTestReport) {
        await acceptActualOutput(_lastTestReport);
    } else if (message.type === 'accept-check') {
        await acceptCheckResult(message);
    } else if (message.type === 'relocate-check' || message.type === 'relocate-checks') {
        await relocateChecks(message);
    } else if (message.type === 'remove-check') {
        await removeCheck(message);
    } else if (message.type === 'edit-test') {
        await editTestInBuilder(message);
    }
}

// ---- Changing a test from its result ----------------------------------------
//
// The report's per-check and per-test buttons. Each names the test by its
// suite, position and name (see templateTests.editCase), changes the suite
// file, then re-runs the same selection so the report shows the effect.

// Update one check to expect what the page shows now, after asking — the
// question says exactly what changes, since this is how a real regression
// gets waved through if the reader isn't looking.
async function acceptCheckResult({ suiteFile, caseIndex, caseName, checkIndex, checkName }, { confirm = true } = {}) {
    try {
        const suiteText = await readWorkspaceText(suiteFile);
        const suite = templateTests.parseSuite(suiteText, suiteFile);
        const testCase = suite.cases[caseIndex];
        const rawCase = testCase && testCase.name === caseName ? JSON.parse(suiteText).cases[caseIndex] : null;
        const rawCheck = rawCase && Array.isArray(rawCase.checks) ? rawCase.checks[checkIndex] : null;
        const parsedCheck = testCase && testCase.checks[checkIndex];
        if (!rawCheck || !parsedCheck || parsedCheck.name !== checkName) {
            throw new Error(`${path.basename(suiteFile)} has changed since the tests ran. Run the tests again, then try once more.`);
        }

        // Accept against a fresh render, not the report's: the template or data
        // may have moved on since.
        const result = await templateTests.runCase(Object.assign({}, testCase, { checks: [] }), templateTestDeps);
        if (result.actual === null || result.actual === undefined) throw new Error('The test\u2019s page doesn\u2019t render at the moment, so there is no result to accept.');
        const accepted = acceptCheck(rawCheck, result.actual);
        if (accepted.error) throw new Error(accepted.error);

        if (confirm) {
            const describe = v => Array.isArray(v) ? v.map(x => `\u201c${x}\u201d`).join(', ') : typeof v === 'string' ? `\u201c${v}\u201d` : String(v);
            const what = accepted.changes.map(c => `${c.what === 'text' ? 'it expected' : `${c.what} was expected to be`} ${describe(c.from)}; the page now has ${describe(c.to)}`).join('. ');
            const choice = await vscode.window.showWarningMessage(
                `Accept the new result for \u201c${checkName}\u201d in \u201c${caseName}\u201d? ${what}. Only accept it if the new result is right.`,
                { modal: true },
                'Accept'
            );
            if (choice !== 'Accept') return null;
        }

        if (!await saveDirtyInputs([suiteFile])) return null;
        const updated = templateTests.editCase(suiteText, suiteFile, caseIndex, caseName, raw => {
            raw.checks[checkIndex] = templateTests.tidyCheck(accepted.check);
        });
        await require('fs').promises.writeFile(suiteFile, updated, 'utf8');
        await rerunAfterEdit();
        return accepted;
    } catch (err) {
        vscode.window.showErrorMessage(`The result wasn\u2019t accepted: ${err.message}`);
        return null;
    }
}

// Change checks that look in the wrong place to look for their text anywhere
// on the page: one check (checkIndex given) or every failed check in the case
// whose text is still on the page. Removing a section above shifts every
// positional check below it onto its neighbour; accepting those would record
// the neighbours' text, and finding them by their text is what fixes them.
async function relocateChecks({ suiteFile, caseIndex, caseName, checkIndex, checkName }, { confirm = true } = {}) {
    try {
        const suiteText = await readWorkspaceText(suiteFile);
        const suite = templateTests.parseSuite(suiteText, suiteFile);
        const testCase = suite.cases[caseIndex];
        const rawCase = testCase && testCase.name === caseName ? JSON.parse(suiteText).cases[caseIndex] : null;
        if (!rawCase || !Array.isArray(rawCase.checks)) {
            throw new Error(`${path.basename(suiteFile)} has changed since the tests ran. Run the tests again, then try once more.`);
        }
        const single = checkIndex !== undefined && checkIndex !== null;
        if (single && (!testCase.checks[checkIndex] || testCase.checks[checkIndex].name !== checkName)) {
            throw new Error(`${path.basename(suiteFile)} has changed since the tests ran. Run the tests again, then try once more.`);
        }

        // Against a fresh render, as accepting is.
        const result = await templateTests.runCase(testCase, templateTestDeps);
        if (result.actual === null || result.actual === undefined) throw new Error('The test’s page doesn’t render at the moment.');
        const indexes = single ? [checkIndex] : result.checks.filter(c => c.relocatable).map(c => c.index);
        if (!indexes.length) throw new Error('No failed check in this test has its text elsewhere on the page now. Run the tests again to see the latest.');
        const moved = new Map();
        for (const i of indexes) {
            const relocated = relocateCheck(rawCase.checks[i], result.actual);
            if (relocated.error) {
                if (single) throw new Error(relocated.error);
                continue;
            }
            moved.set(i, relocated.check);
        }
        if (!moved.size) throw new Error('None of these checks would pass when found by their text.');

        if (confirm) {
            const what = moved.size === 1
                ? `“${testCase.checks[[...moved.keys()][0]].name}” will look for its text anywhere on the page, instead of in one place.`
                : `${moved.size} checks will look for their text anywhere on the page, instead of in one place each.`;
            const choice = await vscode.window.showWarningMessage(
                `${what} This stops them breaking when parts of the page above are added or removed. They'll no longer notice the text moving, only it going missing.`,
                { modal: true },
                'Find by text'
            );
            if (choice !== 'Find by text') return null;
        }

        if (!await saveDirtyInputs([suiteFile])) return null;
        const updated = templateTests.editCase(suiteText, suiteFile, caseIndex, caseName, raw => {
            for (const [i, check] of moved) raw.checks[i] = templateTests.tidyCheck(check);
        });
        await require('fs').promises.writeFile(suiteFile, updated, 'utf8');
        await rerunAfterEdit();
        return [...moved.values()];
    } catch (err) {
        vscode.window.showErrorMessage(`The checks weren’t changed: ${err.message}`);
        return null;
    }
}

// Take one check out of a test, after asking.
async function removeCheck({ suiteFile, caseIndex, caseName, checkIndex, checkName }, { confirm = true } = {}) {
    try {
        const suiteText = await readWorkspaceText(suiteFile);
        const suite = templateTests.parseSuite(suiteText, suiteFile);
        const parsedCheck = suite.cases[caseIndex] && suite.cases[caseIndex].checks[checkIndex];
        if (!parsedCheck || parsedCheck.name !== checkName) {
            throw new Error(`${path.basename(suiteFile)} has changed since the tests ran. Run the tests again, then try once more.`);
        }
        if (confirm) {
            const choice = await vscode.window.showWarningMessage(
                `Remove the check \u201c${checkName}\u201d from \u201c${caseName}\u201d? The test will no longer look at it.`,
                { modal: true },
                'Remove'
            );
            if (choice !== 'Remove') return false;
        }
        if (!await saveDirtyInputs([suiteFile])) return false;
        const updated = templateTests.editCase(suiteText, suiteFile, caseIndex, caseName, raw => {
            raw.checks.splice(checkIndex, 1);
            if (raw.checks.length === 0) delete raw.checks;
        });
        await require('fs').promises.writeFile(suiteFile, updated, 'utf8');
        await rerunAfterEdit();
        return true;
    } catch (err) {
        vscode.window.showErrorMessage(`The check wasn\u2019t removed: ${err.message}`);
        return false;
    }
}

async function rerunAfterEdit() {
    const report = await runTemplateTests({ selection: _lastTestReport ? _lastTestReport.selection : null });
    if (_testReportPanel) showTestReport(report);
    return report;
}

// "Edit test": open the test's template and data in the HTML preview with the
// builder already on that test, where checks can be added by clicking,
// removed and reordered.
async function editTestInBuilder({ suiteFile, caseIndex, caseName }) {
    const suite = templateTests.parseSuite(await readWorkspaceText(suiteFile), suiteFile);
    const testCase = suite.cases[caseIndex];
    if (!testCase || testCase.name !== caseName) {
        vscode.window.showErrorMessage(`${path.basename(suiteFile)} has changed since the tests ran. Run the tests again, then try once more.`);
        return null;
    }
    if (!testCase.dataFile) {
        vscode.window.showWarningMessage(`\u201c${caseName}\u201d has its data written into the suite rather than in a data file, so it can\u2019t be opened in the preview. Edit it in ${path.basename(suiteFile)}.`);
        return null;
    }
    const preview = createNewPreview({ fileName: testCase.template });
    preview.dataUri = testCase.dataFile;
    preview.dataDirty = true;
    preview.builderEdit = (await builtTestsFor(testCase.template, testCase.dataFile)).find(t => t.suiteFile === suiteFile && t.index === caseIndex) || null;
    return openHtmlPreview(preview);
}

// The tests on a template and data file, as the builder edits them: where
// each is, its name, and its checks as written in the suite.
async function builtTestsFor(templateFile, dataFile) {
    const suiteFile = templateTests.defaultSuiteFile(templateFile);
    let suiteText;
    try {
        suiteText = await readWorkspaceText(suiteFile);
    } catch (err) {
        return [];
    }
    const suite = templateTests.parseSuite(suiteText, suiteFile);
    if (suite.error) return [];
    const raw = JSON.parse(suiteText).cases;
    return suite.cases
        .filter(c => c.template === templateFile && c.dataFile === dataFile)
        .map(c => ({
            suiteFile,
            index: c.index,
            name: c.name,
            checks: (Array.isArray(raw[c.index].checks) ? raw[c.index].checks : []).map(templateTests.tidyCheck),
            snapshot: Boolean(raw[c.index].expected)
        }));
}

// The builder asks, when it opens, which tests this preview's template and
// data already have, so one can be picked to edit.
async function listBuiltTests(preview, panel) {
    const tests = preview.dataUri ? await builtTestsFor(preview.templateUri, preview.dataUri) : [];
    return panel.webview.postMessage({ type: 'builderTests', tests });
}

async function runTemplateTestsWithProgress(selection) {
    const report = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Running Liquid template tests', cancellable: true },
        (progress, token) => runTemplateTests({
            selection,
            isCancelled: () => token.isCancellationRequested,
            onStart: testCase => progress.report({ message: testCase.name })
        })
    );
    showTestReport(report);
    return report;
}

// Write the report as a standalone HTML file — for attaching to a ticket or
// keeping alongside a release. Everything it needs is inline.
async function saveTestReport(report) {
    const folders = vscode.workspace.workspaceFolders || [];
    const defaultUri = folders.length
        ? vscode.Uri.file(path.join(folders[0].uri.fsPath, 'liquid-test-report.html'))
        : undefined;
    const target = await vscode.window.showSaveDialog({ defaultUri, filters: { HTML: ['html'] } });
    if (!target) return null;
    await require('fs').promises.writeFile(target.fsPath, templateTests.buildReportHtml(report, { relative: relativePath }), 'utf8');
    vscode.window.showInformationMessage(`Test report saved to ${relativePath(target.fsPath)}`);
    return target.fsPath;
}

// Snapshot workflow: write each case's actual output to its expected file,
// where that file is missing or differs, then re-run. Overwrites files, so it
// always asks first and names how many.
async function acceptActualOutput(report, { confirm = true } = {}) {
    const results = templateTests.acceptableResults(report);
    if (results.length === 0) {
        vscode.window.showInformationMessage('No expected output to update: every case with an expected file already matches.');
        return [];
    }
    if (confirm) {
        const names = results.slice(0, 5).map(r => relativePath(r.expectedFile)).join(', ') + (results.length > 5 ? ', …' : '');
        const choice = await vscode.window.showWarningMessage(
            `Overwrite ${pluralize(results.length, 'expected output file')} with the actual output from the last run? (${names})`,
            { modal: true },
            'Overwrite'
        );
        if (choice !== 'Overwrite') return [];
    }
    const fs = require('fs');
    for (const r of results) {
        await fs.promises.mkdir(path.dirname(r.expectedFile), { recursive: true });
        await fs.promises.writeFile(r.expectedFile, r.actual, 'utf8');
    }
    await runTemplateTests({ selection: report.selection });
    if (_testReportPanel) showTestReport(_lastTestReport);
    return results.map(r => r.expectedFile);
}

function registerTemplateTests(context) {
    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.runTemplateTests', () => runTemplateTestsWithProgress(null)));
    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.showTemplateTestReport', () => {
        return _lastTestReport ? showTestReport(_lastTestReport) : runTemplateTestsWithProgress(null);
    }));
    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.createTemplateTests', uri => createTestsFromDataFiles(uri)));
    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.acceptTemplateTestOutput', async () => {
        if (!_lastTestReport) await runTemplateTests();
        return acceptActualOutput(_lastTestReport);
    }));
    registerTestController(context);
}

// The Test Explorer side. Suites are top-level items keyed by file path; cases
// are their children, keyed "<file>::<name>"; a case's checks are its
// children in turn, keyed "<case id>::<check name>". Each sits on the line of
// its "name" so the editor shows run buttons beside it. Running a check runs
// its case — the output has to be rendered either way — and reports every
// check in it.
function registerTestController(context) {
    if (!vscode.tests || typeof vscode.tests.createTestController !== 'function') return null;

    const controller = vscode.tests.createTestController('reporterLiquidTemplateTests', 'Reporter Liquid templates');
    context.subscriptions.push(controller);

    const caseId = (file, name) => `${file}::${name}`;
    const checkId = (file, caseName, name) => `${caseId(file, caseName)}::${name}`;
    const at = line => new vscode.Range(line - 1, 0, line - 1, 0);

    const syncSuite = async file => {
        const suite = await loadSuite(file);
        const uri = vscode.Uri.file(file);
        let item = controller.items.get(file);
        if (!item) {
            item = controller.createTestItem(file, relativePath(file), uri);
            controller.items.add(item);
        }
        item.error = suite.error || undefined;
        item.children.replace(suite.cases.map(c => {
            const child = controller.createTestItem(caseId(file, c.name), c.name, uri);
            child.range = at(c.line);
            child.children.replace((c.checks || []).map(check => {
                const checkItem = controller.createTestItem(checkId(file, c.name, check.name), check.name, uri);
                if (check.line) checkItem.range = at(check.line);
                return checkItem;
            }));
            return child;
        }));
        return item;
    };

    const syncAll = async () => {
        const files = await discoverSuiteFiles();
        const keep = new Set(files);
        const stale = [];
        controller.items.forEach(item => { if (!keep.has(item.id)) stale.push(item.id); });
        for (const id of stale) controller.items.delete(id);
        for (const file of files) await syncSuite(file);
    };

    controller.resolveHandler = async item => { if (!item) await syncAll(); };
    // Newer editors show a refresh button when this is set; older ones ignore it.
    controller.refreshHandler = () => syncAll();

    const watcher = vscode.workspace.createFileSystemWatcher(templateTests.SUITE_GLOB);
    context.subscriptions.push(watcher);
    watcher.onDidCreate(uri => syncSuite(uri.fsPath));
    watcher.onDidChange(uri => syncSuite(uri.fsPath));
    watcher.onDidDelete(uri => controller.items.delete(uri.fsPath));

    controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, async (request, token) => {
        await syncAll();

        // Turn the request into the file → case-names selection the runner
        // takes, dropping anything the request excludes.
        const excluded = new Set((request.exclude || []).map(item => item.id));
        const wanted = new Map();
        const addCase = (suiteItem, child) => {
            if (excluded.has(child.id)) return;
            if (!wanted.has(suiteItem.id)) wanted.set(suiteItem.id, new Set());
            wanted.get(suiteItem.id).add(child.label);
        };
        const addSuite = suiteItem => {
            if (excluded.has(suiteItem.id)) return;
            if (!wanted.has(suiteItem.id)) wanted.set(suiteItem.id, new Set());
            suiteItem.children.forEach(child => addCase(suiteItem, child));
        };
        if (request.include) {
            for (const item of request.include) {
                // Items are re-created on every sync, so look the current one up
                // by id rather than trusting the object the request carries. A
                // check runs as part of its case.
                const caseItem = item.parent && item.parent.parent ? item.parent : item.parent ? item : null;
                if (caseItem) {
                    const suiteItem = controller.items.get(caseItem.parent.id);
                    const child = suiteItem && suiteItem.children.get(caseItem.id);
                    if (child) addCase(suiteItem, child);
                } else {
                    const suiteItem = controller.items.get(item.id);
                    if (suiteItem) addSuite(suiteItem);
                }
            }
        } else {
            controller.items.forEach(addSuite);
        }

        const run = controller.createTestRun(request);
        const itemFor = (file, name) => {
            const suiteItem = controller.items.get(file);
            return suiteItem && suiteItem.children.get(caseId(file, name));
        };
        for (const [file, names] of wanted) {
            for (const name of names) {
                const item = itemFor(file, name);
                if (item) {
                    run.enqueued(item);
                    item.children.forEach(checkItem => run.enqueued(checkItem));
                }
            }
        }

        await runTemplateTests({
            selection: Array.from(wanted, ([file, only]) => ({ file, only })),
            isCancelled: () => token.isCancellationRequested,
            onSuite: suite => {
                const suiteItem = controller.items.get(suite.file);
                if (suite.error && suiteItem) run.errored(suiteItem, new vscode.TestMessage(suite.error));
            },
            onStart: testCase => {
                const item = itemFor(testCase.suiteFile, testCase.name);
                if (item) run.started(item);
            },
            onResult: (testCase, result) => {
                const item = itemFor(testCase.suiteFile, testCase.name);
                if (!item) return;
                if (result.status === 'passed') run.passed(item, result.durationMs);
                else if (result.status === 'failed') run.failed(item, toTestMessages(result), result.durationMs);
                else run.errored(item, toTestMessages(result), result.durationMs);

                for (const check of result.checks || []) {
                    const checkItem = item.children.get(checkId(testCase.suiteFile, testCase.name, check.name));
                    if (!checkItem) continue;
                    if (check.status === 'passed') run.passed(checkItem);
                    else if (check.status === 'skipped') run.skipped(checkItem);
                    else run.failed(checkItem, check.failures.map(why => located(new vscode.TestMessage(why), result.suiteFile, check.line || result.line)));
                }
            }
        });
        run.end();
    }, true);

    return controller;
}

// One Test Explorer message per failure. An output mismatch becomes a diff
// message, which the editor opens in its own diff view; everything else points
// at the file and line the failure names, or at the case itself.
function toTestMessages(result) {
    const messages = result.failures.map(failure => {
        const message = failure.kind === 'mismatch' && result.expected !== null
            ? vscode.TestMessage.diff(failure.message, result.expected, result.actual)
            : new vscode.TestMessage(failure.message);
        const file = failure.kind === 'mismatch' ? result.suiteFile : (failure.file || result.suiteFile);
        const line = failure.kind === 'mismatch' ? result.line : (failure.file ? (failure.line || 1) : result.line);
        return located(message, file, line);
    });
    // The checks report their own failures; the case says which of them failed.
    const failedChecks = (result.checks || []).filter(c => c.status === 'failed');
    if (failedChecks.length) {
        messages.push(located(new vscode.TestMessage(
            `${pluralize(failedChecks.length, 'check')} failed: ${failedChecks.map(c => c.name).join(', ')}`
        ), result.suiteFile, result.line));
    }
    return messages;
}

function located(message, file, line) {
    message.location = new vscode.Location(vscode.Uri.file(file), new vscode.Position(Math.max(0, (line || 1) - 1), 0));
    return message;
}

// ---- Creating tests from known cases ------------------------------------------
//
// A known case is a template and a data file whose rendered output someone has
// looked at and knows to be right. These turn such cases into test cases: the
// output is rendered now, frozen as the expected file, and the case added to a
// suite (beside the template unless one exists already) — then the suite is run,
// so the reader sees the new cases pass straight away.

// Save the template and data files if they have unsaved edits. A case records
// paths, so an expected output rendered from an unsaved buffer would describe
// files that aren't on disk, and the test would fail on its first real run.
async function saveDirtyInputs(files) {
    const open = vscode.workspace.textDocuments || [];
    const dirty = open.filter(d => d.isDirty && files.includes(d.fileName));
    if (dirty.length === 0) return true;
    const choice = await vscode.window.showWarningMessage(
        `${dirty.map(d => path.basename(d.fileName)).join(', ')} ${dirty.length === 1 ? 'has' : 'have'} unsaved changes. The test records the files as saved on disk.`,
        { modal: true },
        'Save and continue'
    );
    if (choice !== 'Save and continue') return false;
    for (const document of dirty) await document.save();
    return true;
}

// Add a case for each source to the suite beside `templateFile` (or
// `suiteFile`). `sources` are { name, dataFile } or { name, data }, with
// optional `checks` and `snapshot` (false: no expected file, the checks are the
// test). Returns what was added and what was left out and why, or null if the
// reader cancelled.
async function createTestsFromCases(templateFile, sources, { suiteFile = null } = {}) {
    const fs = require('fs');
    suiteFile = suiteFile || templateTests.defaultSuiteFile(templateFile);

    if (!await saveDirtyInputs([templateFile].concat(sources.map(s => s.dataFile).filter(Boolean)))) return null;

    let templateText;
    try {
        templateText = await readWorkspaceText(templateFile);
    } catch (err) {
        vscode.window.showErrorMessage(`Cannot read ${path.basename(templateFile)}: ${err.message}`);
        return null;
    }

    // Render every case first. One that fails to render, or that breaks a rule
    // every case is held to (a duplicate field name), would be a test that
    // fails the moment it is made, so it is left out and the reason reported.
    const rendered = [];
    const rejected = [];
    for (const source of sources) {
        let data = source.data || {};
        if (source.dataFile) {
            try {
                data = JSON.parse(await readWorkspaceText(source.dataFile));
            } catch (err) {
                rejected.push({ name: source.name, reason: `the data file is not valid JSON (${err.message})` });
                continue;
            }
        }
        const { html, diagnostics } = await renderForTest(templateText, data, templateFile);
        const error = diagnostics.find(d => d.severity !== 'warning');
        if (html === null || error) {
            rejected.push({ name: source.name, reason: error ? `${error.title}: ${error.message}` : 'the template did not render' });
            continue;
        }
        // Every check must pass against the output it was built from. One that
        // doesn't would fail on its first run — and for a check made in the
        // builder, it means the builder got something wrong, which the reader
        // should hear now rather than discover later.
        if (source.checks && source.checks.length) {
            const parsed = parseChecks(source.checks);
            const failing = parsed.error
                ? [{ name: 'checks', failures: [parsed.error] }]
                : runChecks(parsed.checks, html).filter(c => c.status !== 'passed');
            if (failing.length) {
                rejected.push({ name: source.name, reason: `${failing.length === 1 ? 'a check doesn\u2019t' : 'some checks don\u2019t'} pass against the current output: ${failing.map(c => `${c.name} (${c.failures[0]})`).join('; ')}` });
                continue;
            }
        }
        rendered.push(Object.assign({}, source, { output: html, warnings: diagnostics.length }));
    }

    // Warnings mean a filter met missing data. Freezing that output as
    // "expected" would bless the gap, so the reader decides, per run.
    const warned = rendered.filter(r => r.warnings > 0);
    let entries = rendered;
    if (warned.length) {
        const choice = await vscode.window.showWarningMessage(
            `${pluralize(warned.length, 'case')} (${warned.map(r => r.name).join(', ')}) ${warned.length === 1 ? 'makes' : 'make'} filters warn about missing data. `
            + 'Saving them as they are allows warnings in those cases, so a test will no longer catch that data going missing.',
            { modal: true },
            'Skip those cases',
            'Allow warnings'
        );
        if (choice === undefined) return null;
        if (choice === 'Skip those cases') {
            for (const r of warned) rejected.push({ name: r.name, reason: 'filters warned about missing data' });
            entries = rendered.filter(r => r.warnings === 0);
        } else {
            entries = rendered.map(r => Object.assign({}, r, { allowWarnings: r.warnings > 0 }));
        }
    }

    let suiteText = null;
    try {
        suiteText = await readWorkspaceText(suiteFile);
    } catch (err) {
        // No suite yet: planNewCases starts one.
    }
    let plan;
    try {
        plan = templateTests.planNewCases({ suiteFile, suiteText, template: templateFile, entries, exists: fs.existsSync });
    } catch (err) {
        vscode.window.showErrorMessage(err.message);
        return null;
    }
    const skipped = rejected.concat(plan.skipped);

    if (plan.added.length === 0) {
        vscode.window.showWarningMessage(`No test cases were created. ${skipped.map(s => `${s.name}: ${s.reason}`).join('; ')}`);
        return { suiteFile, added: [], skipped };
    }
    if (!await saveDirtyInputs([suiteFile])) return null;

    for (const write of plan.writes) {
        await fs.promises.mkdir(path.dirname(write.file), { recursive: true });
        await fs.promises.writeFile(write.file, write.text, 'utf8');
    }
    await fs.promises.writeFile(suiteFile, plan.suiteText, 'utf8');

    const leftOut = skipped.length ? ` Left out: ${skipped.map(s => `${s.name} (${s.reason})`).join('; ')}.` : '';
    vscode.window.showInformationMessage(`Added ${pluralize(plan.added.length, 'test case')} to ${relativePath(suiteFile)}. Review the expected output before committing it.${leftOut}`);

    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(suiteFile), { preview: false, viewColumn: vscode.ViewColumn.One });
    const report = await runTemplateTests({ selection: [{ file: suiteFile, only: new Set(plan.added) }] });
    showTestReport(report);
    return { suiteFile, added: plan.added, skipped, report };
}

// The HTML preview's test builder posts the test it built: a name, its checks
// and whether to also freeze the whole page. The case uses the preview's
// template and data file. The outcome goes back to the builder panel, in
// words, whether it was saved or why not.
async function saveBuiltTest(preview, panel, message) {
    const reply = (ok, text) => panel.webview.postMessage({ type: 'builderResult', ok, message: text });
    const name = typeof message.name === 'string' ? message.name.trim() : '';
    const checks = Array.isArray(message.checks) ? message.checks : [];
    const wholePage = message.wholePage === true;
    if (!name) return reply(false, 'Give the test a name first.');
    // A test renders the template as it is filled in, with the data file's
    // answers; checks picked from any other page wouldn't match it.
    if (Object.keys(preview.fieldAnswers || {}).length) return reply(false, 'This page has answers that aren\u2019t in the data file, so a test wouldn\u2019t see them. Put them under "fields" in the data file, or press Reset answers, then pick what to check.');
    if (message.editing) return updateBuiltTest(preview, reply, name, checks, message);
    if (checks.length === 0 && !wholePage) return reply(false, 'Add at least one check, or tick \u201cAlso check the whole page\u201d.');

    const source = Object.assign(
        { name, checks, snapshot: wholePage },
        preview.dataUri ? { dataFile: preview.dataUri } : { data: {} }
    );
    let result;
    try {
        result = await createTestsFromCases(preview.templateUri, [source]);
    } catch (err) {
        return reply(false, `The test wasn\u2019t saved: ${err.message}`);
    }
    if (!result) return reply(false, 'Cancelled. Nothing was saved.');
    if (result.added.length === 0) {
        return reply(false, `The test wasn\u2019t saved: ${result.skipped.map(s => s.reason).join('; ')}`);
    }
    return reply(true, `Saved \u201c${result.added[0]}\u201d to ${relativePath(result.suiteFile)}. The test report shows it passing.`);
}

// Save an edited test: its checks replaced by the builder's list, in the
// builder's order, and its name changed if the reader changed it. Checks added
// in this session must pass against the current page, as a new test's must.
// Ones already in the test needn't: a test is often opened for editing because
// one of them fails, and moving it or removing another shouldn't be blocked.
async function updateBuiltTest(preview, reply, name, checks, message) {
    const { suiteFile, caseIndex, originalName } = message.editing;
    const fresh = new Set(Array.isArray(message.newChecks) ? message.newChecks : []);
    try {
        const suiteText = await readWorkspaceText(suiteFile);
        const suite = templateTests.parseSuite(suiteText, suiteFile);
        const testCase = suite.cases[caseIndex];
        if (!testCase || testCase.name !== originalName) {
            throw new Error(`${path.basename(suiteFile)} has changed since this test was opened. Close the builder, open it again and pick the test.`);
        }
        const raw = JSON.parse(suiteText).cases[caseIndex];
        if (checks.length === 0 && !raw.expected && !raw.contains && !raw.notContains) {
            throw new Error('A test needs at least one check. To stop testing this page, remove the test from the suite file instead.');
        }

        const added = checks.filter((c, i) => fresh.has(i));
        if (added.length) {
            const result = await templateTests.runCase(Object.assign({}, testCase, { checks: [] }), templateTestDeps);
            if (result.actual === null || result.actual === undefined) throw new Error('The page doesn\u2019t render at the moment, so new checks can\u2019t be tried against it.');
            const parsed = parseChecks(added);
            const failing = parsed.error ? [{ name: 'checks', failures: [parsed.error] }] : runChecks(parsed.checks, result.actual).filter(c => c.status !== 'passed');
            if (failing.length) {
                throw new Error(`${failing.length === 1 ? 'a new check doesn\u2019t' : 'some new checks don\u2019t'} pass against the current output: ${failing.map(c => `${c.name} (${c.failures[0]})`).join('; ')}`);
            }
        }

        const others = new Set(suite.cases.filter((c, i) => i !== caseIndex).map(c => c.name));
        if (name !== originalName && others.has(name)) throw new Error(`another test in ${path.basename(suiteFile)} is already called \u201c${name}\u201d.`);

        if (!await saveDirtyInputs([suiteFile])) return reply(false, 'Cancelled. Nothing was saved.');
        const updated = templateTests.editCase(suiteText, suiteFile, caseIndex, originalName, entry => {
            entry.name = name;
            if (checks.length) entry.checks = checks.map(templateTests.tidyCheck);
            else delete entry.checks;
        });
        await require('fs').promises.writeFile(suiteFile, updated, 'utf8');
        const report = await runTemplateTests({ selection: [{ file: suiteFile, only: new Set([name]) }] });
        showTestReport(report);
        const status = report.suites[0] && report.suites[0].results[0] && report.suites[0].results[0].status;
        return reply(true, `Saved \u201c${name}\u201d. ${status === 'passed' ? 'The test report shows it passing.' : 'Some of its checks still fail: see the test report.'}`);
    } catch (err) {
        return reply(false, `The test wasn\u2019t saved: ${err.message}`);
    }
}

// "Create Tests from Data Files…": one template, any number of data files, a
// case each. Starts from the file right-clicked in the Explorer, the active
// editor's template, or a pick from the workspace's templates.
async function createTestsFromDataFiles(uri) {
    let templateFile = uri && uri.fsPath && /\.liquid$/i.test(uri.fsPath) ? uri.fsPath : null;
    const active = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
    if (!templateFile && active && /\.liquid$/i.test(active.fileName)) templateFile = active.fileName;
    if (!templateFile) {
        const templates = await vscode.workspace.findFiles('**/*.liquid', '**/node_modules/**');
        const picked = await vscode.window.showQuickPick(
            templates.map(t => ({ label: path.basename(t.fsPath), description: relativePath(t.fsPath), value: t.fsPath })),
            { placeHolder: 'Choose the template to create tests for' }
        );
        if (!picked) return null;
        templateFile = picked.value;
    }

    const suiteFile = templateTests.defaultSuiteFile(templateFile);
    const picked = await pickDataFiles(templateFile, {
        many: true,
        placeHolder: `Choose the data files whose output from ${path.basename(templateFile)} you know is right \u2014 one test case each`
    });
    if (!picked || picked.length === 0) return null;

    const sources = picked.map(p => ({ name: path.basename(p.value, path.extname(p.value)), dataFile: p.value }));
    return createTestsFromCases(templateFile, sources, { suiteFile });
}

// ---- Updates from GitHub Releases ---------------------------------------------
//
// The extension is shared as a .vsix rather than through a marketplace, so it
// keeps itself current: once a day, when it starts, it asks GitHub for the
// latest release and offers to install it if it's newer. The download is
// checked against the SHA-256 fingerprint GitHub publishes for the file before
// VS Code installs it. The decisions live in updates.js; this is the network
// and the prompts.

const UPDATE_KEYS = { lastChecked: 'reporterLiquidPreview.updates.lastChecked', skipped: 'reporterLiquidPreview.updates.skipped' };
const EXTENSION_MANIFEST = require('./package.json');

// GET over HTTPS, following GitHub's redirects to its download host. The
// extension host routes Node's https through VS Code's proxy settings, so a
// corporate proxy is honoured.
function httpsGet(url, { accept = '*/*', redirects = 5, timeoutMs = 20000 } = {}) {
    const https = require('https');
    return new Promise((resolve, reject) => {
        if (!/^https:\/\//.test(url)) return reject(new Error(`refusing a non-HTTPS address (${url})`));
        const request = https.get(url, { headers: { 'User-Agent': `${EXTENSION_MANIFEST.name}/${EXTENSION_MANIFEST.version}`, Accept: accept } }, response => {
            const { statusCode, headers } = response;
            if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location && redirects > 0) {
                response.resume();
                return resolve(httpsGet(new URL(headers.location, url).toString(), { accept, redirects: redirects - 1, timeoutMs }));
            }
            if (statusCode !== 200) {
                response.resume();
                const why = statusCode === 403 || statusCode === 429 ? 'GitHub is limiting requests from this network for now; try again later' : `GitHub answered ${statusCode}`;
                return reject(new Error(why));
            }
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
        });
        request.setTimeout(timeoutMs, () => request.destroy(new Error('GitHub didn’t answer in time')));
        request.on('error', reject);
    });
}

const updateTransport = {
    getJson: async url => JSON.parse((await httpsGet(url, { accept: 'application/vnd.github+json' })).toString('utf8')),
    download: url => httpsGet(url, { accept: 'application/octet-stream' })
};

function updatesEnabled() {
    const config = vscode.workspace.getConfiguration && vscode.workspace.getConfiguration('reporterLiquidPreview');
    return !config || config.get('checkForUpdates', true) !== false;
}

// Look for a newer release and offer it. Automatic checks (on start-up) are
// once a day at most, respect the setting and a skipped version, and say
// nothing when there's nothing to say — no network, GitHub busy, up to date.
// "Check for Updates" always checks, always offers, and always answers.
async function checkForUpdates(context, { manual = false, transport = updateTransport, now = Date.now() } = {}) {
    const state = context && context.globalState;
    if (!manual && (!state || !updatesEnabled())) return { outcome: 'off' };
    if (!updates.checkIsDue({ lastChecked: state && state.get(UPDATE_KEYS.lastChecked), now, manual })) return { outcome: 'not-due' };
    if (state) await state.update(UPDATE_KEYS.lastChecked, now);

    const current = EXTENSION_MANIFEST.version;
    const apiUrl = updates.latestReleaseUrl(EXTENSION_MANIFEST.repository && EXTENSION_MANIFEST.repository.url);
    let release;
    try {
        if (!apiUrl) throw new Error('the extension doesn’t know which GitHub repository it comes from');
        release = updates.describeRelease(await transport.getJson(apiUrl), EXTENSION_MANIFEST.name);
    } catch (err) {
        if (manual) vscode.window.showErrorMessage(`Couldn’t check for updates: ${err.message}.`);
        return { outcome: 'error', error: err };
    }

    const skipped = state && state.get(UPDATE_KEYS.skipped);
    if (!updates.shouldOffer({ release, current, skipped, manual })) {
        if (manual) vscode.window.showInformationMessage(`Reporter Liquid Preview is up to date (${current}).`);
        return { outcome: 'up-to-date' };
    }

    const choice = await vscode.window.showInformationMessage(
        `Reporter Liquid Preview ${release.version} is available (you have ${current}).`,
        'Install', 'What’s new', 'Skip this version'
    );
    if (choice === 'Install') return installUpdate(release, transport);
    if (choice === 'What’s new') {
        if (release.pageUrl && vscode.env && vscode.env.openExternal) await vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
        return { outcome: 'shown-notes', release };
    }
    if (choice === 'Skip this version' && state) {
        await state.update(UPDATE_KEYS.skipped, release.version);
        return { outcome: 'skipped', release };
    }
    return { outcome: 'dismissed', release };
}

// Download the release's .vsix, check it is byte for byte the file GitHub
// published, and have VS Code install it. If anything goes wrong, say what,
// and point at the release page, where it can be installed by hand.
async function installUpdate(release, transport = updateTransport) {
    const fs = require('fs');
    const os = require('os');
    const offerPage = async message => {
        const open = await vscode.window.showErrorMessage(`${message} You can install it by hand from the release page with “Install from VSIX…”.`, 'Open release page');
        if (open && release.pageUrl && vscode.env && vscode.env.openExternal) await vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
    };
    try {
        const buffer = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Downloading Reporter Liquid Preview ${release.version}…` },
            () => transport.download(release.downloadUrl)
        );
        const verdict = updates.verifyDownload(buffer, release.sha256);
        if (!verdict.ok) {
            await offerPage(verdict.reason);
            return { outcome: 'not-verified', release };
        }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reporter-liquid-preview-'));
        const file = path.join(dir, release.fileName);
        fs.writeFileSync(file, buffer);
        await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
        const reload = await vscode.window.showInformationMessage(`Reporter Liquid Preview ${release.version} is installed. Reload the window to start using it.`, 'Reload now');
        if (reload === 'Reload now') await vscode.commands.executeCommand('workbench.action.reloadWindow');
        return { outcome: 'installed', release, file };
    } catch (err) {
        await offerPage(`Reporter Liquid Preview ${release.version} couldn’t be installed automatically (${err.message}).`);
        return { outcome: 'failed', release, error: err };
    }
}

function registerUpdates(context) {
    context.subscriptions.push(vscode.commands.registerCommand('reporterLiquidPreview.checkForUpdates', () => checkForUpdates(context, { manual: true })));
    // Not while developing the extension itself, and not without somewhere to
    // remember when the last check was (a test harness, say).
    const developing = vscode.ExtensionMode && context.extensionMode === vscode.ExtensionMode.Development;
    if (!context.globalState || developing) return;
    // A few seconds after start-up, so it never competes with opening a preview.
    const timer = setTimeout(() => { checkForUpdates(context).catch(() => { }); }, 5000);
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
}

function deactivate() { }

module.exports = {
    activate,
    deactivate
};

// VS Code only ever calls activate and deactivate. The rest is exported for the
// test suite (see test/README.md), which drives the preview refreshes against a
// stubbed vscode module and checks the HTML they produce.
Object.assign(module.exports, {
    acceptActualOutput,
    buildErrorPaneHtml,
    buildFullPreviewContent,
    buildHtmlPreviewChrome,
    selectPdfConfig,
    rebaseCssUrls,
    queueRefresh,
    highlightHtml,
    highlightHtmlInBlocks,
    refreshIfShown,
    refreshWhenShown,
    setPreviewView,
    setPreviewPicking,
    dataWithAnswers,
    buildPreviewHtml,
    cleanLiquidMessage,
    createTestsFromCases,
    createTestsFromDataFiles,
    clearPreviewDiagnostics,
    dedupeDiagnostics,
    formatHtml,
    htmlPreviewStyles,
    jsonDiagnostic,
    liquidEngine,
    markdownToHtml,
    parseTagArgs,
    refreshHtmlFullPanel,
    refreshHtmlPanel,
    registerCustomFilters,
    registerCustomTags,
    renderForTest,
    runTemplateTests,
    saveBuiltTest,
    saveSelectPdfSettings,
    acceptCheckResult,
    checkForUpdates,
    installUpdate,
    registerUpdates,
    removeCheck,
    relocateChecks,
    editTestInBuilder,
    builtTestsFor,
    listBuiltTests,
    openHtmlPreview,
    findDataFiles,
    pickDataFiles,
    showTestReport,
    snippetOf,
    strayTagDiagnostics,
    exportSpec,
    tokenLocation,
    toTestMessages,
    wirePreviewMessages
});