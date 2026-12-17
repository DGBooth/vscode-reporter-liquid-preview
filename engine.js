// The rendering engine: LiquidJS with Reporter's custom tags and filters, and
// the bookkeeping that lets a warning or error say where in the template it
// came from. Nothing here touches `vscode`, so the preview (extension.js) and
// the command-line test runner (bin/liquid-test.js) render through exactly the
// same code.

const liquid = require('liquidjs');
const liquidEngine = new liquid();

// Accumulates warnings during a single render pass. Set to [] before rendering, null otherwise.
let _currentWarnings = null;

// The token of the template currently being rendered — see trackRenderPosition.
// Filters and custom tags are handed their arguments and nothing else, so this
// is the only way for a warning raised inside one to say where it came from.
let _currentToken = null;

// register custom Liquid tags used in templates
registerCustomTags(liquidEngine);
trackRenderPosition(liquidEngine);

// Parse a Liquid tag argument string into an object.
// e.g. '"fieldName", title: "My Title", lines: 1' → { name: "fieldName", title: "My Title", lines: 1 }
// An unquoted first argument is treated as a Liquid variable reference → { nameVar: "varName", ... }
function parseTagArgs(argsStr) {
    const result = {};
    if (!argsStr) return result;
    const nameMatch = argsStr.match(/^\s*['"]([^'"]+)['"]/);
    if (nameMatch) {
        result.name = nameMatch[1];
    } else {
        // Unquoted first argument (not a key:value pair) is a variable whose runtime value is the name:
        // `choiceName`, or a path into one, `provision.urn` or `names[0]`.
        const varMatch = argsStr.match(/^\s*([a-zA-Z_][\w-]*(?:\.[\w-]+|\[[^\]]*\])*)(?!\s*:)/);
        if (varMatch) result.nameVar = varMatch[1];
    }
    const kvRegex = /(\w+):\s*(?:"([^"]*)"|'([^']*)'|(\d+(?:\.\d+)?))/g;
    let m;
    while ((m = kvRegex.exec(argsStr)) !== null) {
        const key = m[1];
        result[key] = m[4] !== undefined ? parseFloat(m[4]) : (m[2] !== undefined ? m[2] : m[3]);
    }
    return result;
}

// The heading Reporter shows above an optional, an editor or a choice: its
// title, when it has one.
function titleHtml(args) {
    return args.title !== undefined && args.title !== '' ? `<span class="editor-intro">${escapeHtml(args.title)}</span>` : '';
}

// Resolve the tag name from parsed args: either a literal string or a variable looked up in context.
//
// The variable is looked up as Liquid looks up any value: among the template's
// own (assign, capture, a loop's variable) as well as the data. Looking in the
// data alone gave a name set by the template no value, so a choice named per
// item in a loop had no name: its radio buttons weren't one group, so choosing
// one didn't clear the other, and it had no field to answer.
async function resolveTagName(args, ctx) {
    if (args.name) return args.name;
    if (args.nameVar) {
        const resolved = ctx && typeof ctx.get === 'function' ? await ctx.get(args.nameVar) : undefined;
        if (resolved !== undefined && resolved !== null && String(resolved) !== '') return String(resolved);
        addWarning(`This field's name comes from ${args.nameVar}, which has no value here, so the field has no name: its answer can't be kept, and a choice's options don't clear each other.`);
    }
    return '';
}

// What a field tag (optional, editor, choice) needs to know about the render it
// is in: the answers given so far, and whether the document is being filled in
// ('edit': the tags draw their tick boxes, text boxes and radio buttons) or
// read ('view': the document as it goes to the PDF, with only the answers'
// results). `unanswered` is what `fields.<name>` holds before the reader has
// answered, which the render fills in (see renderWithDiagnostics).
function fieldState(ctx, name, unanswered) {
    const envs = (ctx && ctx.environments) || {};
    const tracker = envs._rlpTracker;
    const fields = (tracker && tracker.fields) || envs.fields || {};
    if (tracker && tracker.defaults && name && !tracker.defaults.has(name)) tracker.defaults.set(name, unanswered);
    const answer = fields[name] !== undefined && fields[name] !== null ? String(fields[name]) : unanswered;
    return { answer, view: !!tracker && tracker.mode === 'view' };
}

// Record a tag name into the per-render duplicate tracker (injected via render
// context), along with where each use appeared and the variable it was named
// by, if any, so a clash can be pointed at rather than only named. Names come
// from the values variables take as the template runs, so a clash between a
// variable's value and another field's name, or a loop giving one name to
// every item, is caught as it happens.
function trackTagName(name, ctx, args = {}) {
    const tracker = ctx && ctx.environments && ctx.environments._rlpTracker;
    if (!tracker || !name) return;
    const use = Object.assign({}, currentLocation(), { via: args.nameVar || null });
    const uses = tracker.seen.get(name);
    if (uses) {
        uses.push(use);
        if (!tracker.dupes.includes(name)) tracker.dupes.push(name);
    } else {
        tracker.seen.set(name, [use]);
    }
}

// Keep _currentToken pointing at the template being rendered, so warnings and
// errors raised deep inside a filter or a custom tag can name their line.
//
// The loop mirrors LiquidJS's own Render.renderTemplates rather than handing it
// the whole list at once, so each template can be bracketed individually. Error
// handling is left to the original — each single-template call still wraps its
// own RenderError — except for RenderBreakError, which carries the HTML
// rendered before a {% break %} and would otherwise only see the one template
// we passed down.
//
// While a render is mapped (see renderWithDiagnostics' `sources`), the loop
// also records which template made each piece of the output: see the source
// map, below.
function trackRenderPosition(engine) {
    const renderTemplates = engine.renderer.renderTemplates.bind(engine.renderer);
    engine.renderer.renderTemplates = async function (templates, ctx) {
        let html = '';
        const mapping = _mapping;
        const segments = mapping ? [] : null;
        for (const template of templates) {
            const previousToken = _currentToken;
            _currentToken = template.token || previousToken;
            const frame = mapping ? { calls: [] } : null;
            if (frame) mapping.push(frame);
            try {
                const piece = await renderTemplates([template], ctx);
                if (frame) segments.push(segmentOf(template, html.length, piece, frame.calls));
                html += piece;
            } catch (err) {
                if (err.name === 'RenderBreakError') {
                    const inner = err.resolvedHTML || '';
                    if (frame) segments.push(segmentOf(template, html.length, inner, frame.calls));
                    err.resolvedHTML = html + inner;
                    // The loop takes this as the iteration's output; map it.
                    if (frame) {
                        mapping.pop();
                        reportCall(mapping, err.resolvedHTML, segments);
                        mapping.push(frame);
                    }
                }
                throw err;
            } finally {
                _currentToken = previousToken;
                if (frame) mapping.pop();
            }
        }
        if (mapping) reportCall(mapping, html, segments);
        return html;
    };
}

// ---- where the output came from ------------------------------------------------
//
// The HTML preview lets a reader click part of the page to go to the template
// line that made it. The render itself is left alone: markers in the output
// would be seen by the template too ({% capture %} takes its output as a
// string, an editor its content as text). Instead, each pass through the loop
// above records, for each template it renders, where its output starts and
// ends, and where in that output the renders it made in turn (a block's body,
// each time round a loop) came out. A render whose output doesn't appear as it
// is, captured or filtered, maps no further than the tag that took it.
// annotateSources then looks each opening tag of the finished output up.

// The renders in progress, innermost last, while a render is mapped; else null.
let _mapping = null;
// The map of the last mapped render: { out, segments } for the whole output.
let _lastSourceMap = null;

function reportCall(mapping, out, segments) {
    const parent = mapping[mapping.length - 1];
    if (parent) parent.calls.push({ out, segments });
    else _lastSourceMap = { out, segments };
}

// One template's part of a render's output: [start, end), the template's
// token, and the renders it made, each where its output is found in this one.
function segmentOf(template, start, piece, calls) {
    const groups = [];
    let cursor = 0;
    for (const call of calls) {
        if (!call.out) continue;
        const at = piece.indexOf(call.out, cursor);
        if (at === -1) continue;
        groups.push({ base: at, end: at + call.out.length, segments: call.segments });
        cursor = at + call.out.length;
    }
    return { start, end: start + piece.length, template, groups };
}

// The innermost segment holding `offset`, in a sorted list, by halving.
function segmentAt(segments, offset) {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const s = segments[mid];
        if (offset < s.start) hi = mid - 1;
        else if (offset >= s.end) lo = mid + 1;
        else return s;
    }
    return null;
}

// The template position that made the output at `offset`: { line, col }, or
// null where no template of this file made it.
function sourceAt(map, offset) {
    let segments = map.segments;
    let at = offset;
    let found = null;
    for (;;) {
        const segment = segmentAt(segments, at);
        if (!segment) break;
        const within = at - segment.start;
        const group = segment.groups.find(g => within >= g.base && within < g.end);
        if (group) {
            segments = group.segments;
            at = within - group.base;
            found = { segment, within };
            continue;
        }
        return positionIn(segment, within);
    }
    return found ? positionIn(found.segment, found.within) : null;
}

// A position in the template for `within` characters into a segment's output.
// Markup straight from the template is copied as it is, so it has the exact
// line and column; anything a tag or {{ }} made is that tag's position.
function positionIn(segment, within) {
    const token = segment.template && segment.template.token;
    if (!token || typeof token.line !== 'number' || token.file) return null;
    const col = typeof token.col === 'number' ? token.col : 1;
    if (token.type !== 'html' || typeof token.raw !== 'string') return { line: token.line, col };
    // The token's value is its raw text less the whitespace {%- -%} trimmed.
    const value = typeof segment.template.str === 'string' ? segment.template.str : token.value;
    const lead = Math.max(0, token.raw.indexOf(value));
    const upTo = token.raw.slice(0, lead + within);
    const lastBreak = upTo.lastIndexOf('\n');
    let line = token.line;
    for (let i = upTo.indexOf('\n'); i !== -1; i = upTo.indexOf('\n', i + 1)) line++;
    return { line, col: lastBreak === -1 ? col + upTo.length : upTo.length - lastBreak };
}

// The output with each opening tag marked with where in the template it came
// from: data-rlp-at="line:col", after the tag's name. Only the copy the
// preview shows is marked; stripSources takes the marks out again.
function annotateSources(html, map) {
    if (!map || map.out !== html) return html;
    let out = '';
    let offset = 0;
    for (const tok of tokenizeHtml(html)) {
        const whole = tok.type === 'raw' ? tok.openTag + tok.body + tok.closeTag : tok.text;
        const opens = tok.type === 'raw' || (tok.type === 'tag' && tok.kind === 'open');
        const position = opens ? sourceAt(map, offset) : null;
        const name = position ? /^<[a-zA-Z][a-zA-Z0-9-]*/.exec(whole) : null;
        out += name ? `${name[0]} data-rlp-at="${position.line}:${position.col}"${whole.slice(name[0].length)}` : whole;
        offset += whole.length;
    }
    return out;
}

function stripSources(html) {
    return String(html).replace(/ data-rlp-at="\d+:\d+"/g, '');
}

// Record a warning raised at the position currently being rendered.
function addWarning(message) {
    if (_currentWarnings) _currentWarnings.push({ message, location: currentLocation() });
}

// Where in the template rendering has reached, or null outside a render pass.
function currentLocation() {
    return tokenLocation(_currentToken);
}

// A position from a LiquidJS token: 1-based line and column, plus the source
// text of the construct itself so a pane entry is recognisable without having
// to leave the preview to look it up.
function tokenLocation(token) {
    if (!token || typeof token.line !== 'number') return null;
    return {
        line: token.line,
        col: typeof token.col === 'number' ? token.col : 1,
        snippet: snippetOf(token.raw)
    };
}

// Collapse a chunk of source to a single readable line for display.
function snippetOf(text) {
    const oneLine = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return oneLine.length > 120 ? oneLine.slice(0, 119) + '\u2026' : oneLine;
}

// Convert Markdown text to HTML for the markdownify filter. Supports the
// common constructs used in Reporter templates: headings, paragraphs,
// unordered/ordered lists (nested by indentation), blockquotes, fenced code
// blocks, horizontal rules, and inline bold/italic/code/links/images.
// Raw HTML in the source passes through untouched, as in standard Markdown.
function markdownToHtml(md) {
    const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
    const out = [];

    // Inline markdown within a single block of text.
    const renderInline = text => {
        // Code spans are extracted first so their contents are not treated as markup.
        const codeSpans = [];
        text = text.replace(/`([^`]+)`/g, (_, code) => {
            codeSpans.push(`<code>${escapeHtml(code)}</code>`);
            return `\u0000${codeSpans.length - 1}\u0000`;
        });
        text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img src="$2" alt="$1">');
        text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
        text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
        text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
        text = text.replace(/\*([^*]+)\*/g, '<em>$1</em>');
        // Underscore emphasis only at word boundaries, so snake_case survives.
        text = text.replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/g, '$1<em>$2</em>');
        return text.replace(/\u0000(\d+)\u0000/g, (_, i) => codeSpans[i]);
    };

    // Stack of currently open lists: { indent, tag } from outermost to innermost.
    let listStack = [];
    const closeListsTo = depth => {
        while (listStack.length > depth) {
            out.push(`</li></${listStack.pop().tag}>`);
        }
    };

    let paragraph = [];
    const flushParagraph = () => {
        if (paragraph.length === 0) return;
        // Two or more trailing spaces on a line force a hard break.
        const body = paragraph.map(l => l.replace(/ {2,}$/, '<br>')).join('\n');
        out.push(`<p>${renderInline(body)}</p>`);
        paragraph = [];
    };
    const flushBlocks = () => { flushParagraph(); closeListsTo(0); };

    let i = 0;
    while (i < lines.length) {
        const line = lines[i];

        // Fenced code block: everything up to the closing fence is literal.
        const fence = line.match(/^\s*```/);
        if (fence) {
            flushBlocks();
            const body = [];
            i++;
            while (i < lines.length && !/^\s*```/.test(lines[i])) {
                body.push(lines[i]);
                i++;
            }
            i++; // skip the closing fence
            out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
            continue;
        }

        // Blank line ends the current paragraph and any open lists.
        if (!line.trim()) {
            flushBlocks();
            i++;
            continue;
        }

        const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
        if (heading) {
            flushBlocks();
            out.push(`<h${heading[1].length}>${renderInline(heading[2])}</h${heading[1].length}>`);
            i++;
            continue;
        }

        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            flushBlocks();
            out.push('<hr>');
            i++;
            continue;
        }

        const quote = line.match(/^\s*>\s?(.*)$/);
        if (quote) {
            flushBlocks();
            const body = [quote[1]];
            i++;
            while (i < lines.length) {
                const m = lines[i].match(/^\s*>\s?(.*)$/);
                if (!m) break;
                body.push(m[1]);
                i++;
            }
            out.push(`<blockquote>${markdownToHtml(body.join('\n'))}</blockquote>`);
            continue;
        }

        const listItem = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
        if (listItem) {
            flushParagraph();
            const indent = listItem[1].length;
            const tag = /\d/.test(listItem[2]) ? 'ol' : 'ul';
            // Close lists deeper than this item's indentation.
            while (listStack.length && indent < listStack[listStack.length - 1].indent) {
                out.push(`</li></${listStack.pop().tag}>`);
            }
            const top = listStack[listStack.length - 1];
            if (!top || indent > top.indent) {
                listStack.push({ indent, tag });
                out.push(`<${tag}><li>` + renderInline(listItem[3]));
            } else if (top.tag !== tag) {
                out.push(`</li></${listStack.pop().tag}>`);
                listStack.push({ indent, tag });
                out.push(`<${tag}><li>` + renderInline(listItem[3]));
            } else {
                out.push('</li><li>' + renderInline(listItem[3]));
            }
            i++;
            continue;
        }

        // A non-blank, non-marker line while a list is open continues the last item.
        if (listStack.length > 0) {
            out[out.length - 1] += ' ' + renderInline(line.trim());
            i++;
            continue;
        }

        paragraph.push(line);
        i++;
    }
    flushBlocks();
    return out.join('\n');
}

// The money filter's format, made once: toLocaleString with options builds a
// new formatter on every call, which made `money` in a loop most of the cost
// of rendering a long report. The output is the same.
const MONEY_FORMAT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function registerCustomFilters(engine) {
    // markdownify filter: render Markdown text as HTML, as in Reporter
    // (e.g. "- Test" becomes a bullet point). The wrapper div lets the
    // preview stylesheet trim the outer margins of the first/last block, so
    // the output sits flush with surrounding content as it does in Reporter
    // instead of showing a blank line where the leading <p>'s default
    // margin-top would be.
    engine.registerFilter('markdownify', value => {
        if (value == null) {
            addWarning('markdownify filter: value is missing (returned empty)');
            return '';
        }
        return `<div class="rlp-markdown">${markdownToHtml(value)}</div>`;
    });

    // money filter: rounds to 2 decimal places or appends .00 if no decimals, with comma separators
    engine.registerFilter('money', value => {
        const num = parseFloat(value);
        if (isNaN(num)) return value;
        return MONEY_FORMAT.format(num);
    });

    // slice filter: override built-in to warn instead of error when the value is missing
    engine.registerFilter('slice', (v, begin, length = 1) => {
        if (v == null) {
            addWarning('slice filter: value is missing (returned empty)');
            return '';
        }
        begin = begin < 0 ? v.length + begin : begin;
        return v.slice(begin, begin + length);
    });

    // where filter: override built-in to warn instead of error when the value is missing
    engine.registerFilter('where', (arr, property, value) => {
        if (arr == null) {
            addWarning(`where filter: array is missing (filtering by property "${property}")`);
            return [];
        }
        return arr.filter(obj => value === undefined ? (obj[property] !== false && obj[property] !== undefined && obj[property] !== null) : obj[property] === value);
    });

    // sort filter: override built-in to warn on null and support sorting by property key
    engine.registerFilter('sort', (arr, property) => {
        if (arr == null) {
            addWarning('sort filter: array is missing (returned empty)');
            return [];
        }
        const sorted = [...arr];
        if (property) {
            sorted.sort((a, b) => {
                const av = a == null ? null : a[property];
                const bv = b == null ? null : b[property];
                if (av == null && bv == null) return 0;
                if (av == null) return 1;
                if (bv == null) return -1;
                if (av < bv) return -1;
                if (av > bv) return 1;
                return 0;
            });
        } else {
            sorted.sort((a, b) => {
                if (a == null && b == null) return 0;
                if (a == null) return 1;
                if (b == null) return -1;
                if (a < b) return -1;
                if (a > b) return 1;
                return 0;
            });
        }
        return sorted;
    });

    // json filter: serialize a value as JSON, as in the LiquidJS built-in
    // (https://liquidjs.com/filters/json.html), but pretty-printed with a
    // 2-space indent by default for readability. An optional argument
    // overrides the indentation, e.g. {{ value | json: 4 }} or
    // {{ value | json: 0 }} for compact single-line output.
    engine.registerFilter('json', (value, space = 2) => JSON.stringify(value, null, space));

    // sort_natural filter: case-insensitive sort, optionally by property key
    engine.registerFilter('sort_natural', (arr, property) => {
        if (arr == null) {
            addWarning('sort_natural filter: array is missing (returned empty)');
            return [];
        }
        const sorted = [...arr];
        const cmpNatural = (a, b) => {
            if (a == null && b == null) return 0;
            if (a == null) return 1;
            if (b == null) return -1;
            return String(a).toLowerCase().localeCompare(String(b).toLowerCase());
        };
        if (property) {
            sorted.sort((a, b) => cmpNatural(a == null ? null : a[property], b == null ? null : b[property]));
        } else {
            sorted.sort(cmpNatural);
        }
        return sorted;
    });
}

// register custom Liquid filters used in templates
registerCustomFilters(liquidEngine);

function registerCustomTags(engine) {
    // echo tag: `{% echo value | filter %}` is `{{ value | filter }}`. Reporter
    // accepts it, as Liquid does, but LiquidJS only gained the tag in version 10
    // and this runs 8. It's parsed as the output tag it stands for, so values,
    // filters and the null-tolerant warnings behave exactly as they do in
    // {{ }}, and the pieces are given the tag's own position, so a problem in
    // one is located at the echo and not on line 1 of a template of one tag.
    engine.registerTag('echo', {
        parse(tagToken) {
            if (!String(tagToken.args || '').trim()) throw new Error('echo needs a value, as in {% echo name %}');
            this.output = this.liquid.parse(`{{ ${tagToken.args} }}`);
            for (const piece of this.output) {
                if (!piece.token) continue;
                piece.token.line = tagToken.line;
                piece.token.col = tagToken.col;
                piece.token.raw = tagToken.raw;
            }
        },
        render(ctx) {
            return this.liquid.renderer.renderTemplates(this.output, ctx);
        }
    });

    // optional tag: renders a checkbox wrapper with inner content
    engine.registerTag('optional', {
        parse(tagToken, remainTokens) {
            this.args = parseTagArgs(tagToken.args);
            this.templates = [];
            const stream = this.liquid.parser.parseStream(remainTokens)
                .on('tag:endoptional', () => stream.stop())
                .on('template', tpl => this.templates.push(tpl))
                .on('end', () => { throw new Error('optional tag not closed'); });
            stream.start();
        },
        async render(ctx) {
            const name = await resolveTagName(this.args, ctx);
            trackTagName(name, ctx, this.args);
            const { answer, view } = fieldState(ctx, name, 'false');
            // In the PDF an optional part is there or it isn't.
            if (view) return answer === 'true' ? await this.liquid.renderer.renderTemplates(this.templates, ctx) : '';
            const checkedAttr = answer === 'true' ? ' checked=""' : '';
            const inner = await this.liquid.renderer.renderTemplates(this.templates, ctx);
            return `<div id="${name}-wrapper" class="editor " data-editor-id="${name}">${titleHtml(this.args)}<label for="${name}"><input type="checkbox" id="${name}" name="${name}" data-editor-id="${name}" value="true"${checkedAttr}><span class="optional-content">${inner}</span></label></div>`;
        }
    });

    // editor tag: renders an input or textarea wrapped in a div, holding the
    // answer, or the text between the tags until there is one
    engine.registerTag('editor', {
        parse(tagToken, remainTokens) {
            this.args = parseTagArgs(tagToken.args);
            this.templates = [];
            const stream = this.liquid.parser.parseStream(remainTokens)
                .on('tag:endeditor', () => stream.stop())
                .on('template', tpl => this.templates.push(tpl))
                .on('end', () => { throw new Error('editor tag not closed'); });
            stream.start();
        },
        async render(ctx) {
            const name = await resolveTagName(this.args, ctx);
            trackTagName(name, ctx, this.args);
            const lines = this.args.lines !== undefined ? this.args.lines : 1;
            const placeholder = this.args.placeholder || '';
            const maxlength = this.args.maxlength !== undefined ? this.args.maxlength : 100;
            const minlength = this.args.minlength !== undefined ? this.args.minlength : 0;
            // What's between the tags is the box's starting text: there when
            // the box is first shown, for the reader to keep or change, and the
            // field's value until they do. It's trimmed, so laying the tag out
            // over lines (the house style) doesn't put a line break before it.
            const initial = (await this.liquid.renderer.renderTemplates(this.templates, ctx)).trim();
            const { answer: value, view } = fieldState(ctx, name, initial);
            // In the PDF, the text that was typed, with its line breaks.
            if (view) return escapeHtml(value).replace(/\r?\n/g, '<br>');
            if (lines <= 1) {
                return `<div id="editor-wrapper-${name}" class="editor ">${titleHtml(this.args)}<input type="text" id="${name}" data-editor-id="${name}" maxlength="${maxlength}" minlength="${minlength}" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(value)}"></div>`;
            } else {
                return `<div id="editor-wrapper-${name}" class="editor ">${titleHtml(this.args)}<textarea id="${name}" data-editor-id="${name}" maxlength="${maxlength}" minlength="${minlength}" placeholder="${escapeHtml(placeholder)}" rows="${lines}">${escapeHtml(value)}</textarea></div>`;
            }
        }
    });

    // choice tag: renders radio buttons for each 'or'-separated block
    engine.registerTag('choice', {
        parse(tagToken, remainTokens) {
            this.args = parseTagArgs(tagToken.args);
            this.parts = [[]];
            const stream = this.liquid.parser.parseStream(remainTokens)
                .on('tag:or', () => this.parts.push([]))
                .on('tag:endchoice', () => stream.stop())
                .on('template', tpl => this.parts[this.parts.length - 1].push(tpl))
                .on('end', () => { throw new Error('choice tag not closed'); });
            stream.start();
        },
        async render(ctx) {
            const name = await resolveTagName(this.args, ctx);
            trackTagName(name, ctx, this.args);
            const { answer: selectedValue, view } = fieldState(ctx, name, '0');
            // In the PDF, the chosen option's content alone.
            if (view) {
                const chosen = /^\d+$/.test(selectedValue) ? this.parts[Number(selectedValue)] : null;
                return chosen ? await this.liquid.renderer.renderTemplates(chosen, ctx) : '';
            }
            let labelsHtml = '';
            for (let i = 0; i < this.parts.length; i++) {
                const checkedAttr = String(i) === selectedValue ? ' checked=""' : '';
                const inner = await this.liquid.renderer.renderTemplates(this.parts[i], ctx);
                labelsHtml += `<label for="${name}-${i + 1}"><input type="radio" id="${name}-${i + 1}" name="${name}" data-editor-id="${name}" value="${i}"${checkedAttr}><span class="choice-content">${inner}</span></label>`;
            }
            return `<div id="${name}-wrapper" class="editor " data-editor-id="${name}">${titleHtml(this.args)}${labelsHtml}</div>`;
        }
    });
}

function pluralize(count, singular, plural) {
    return `${count} ${count === 1 ? singular : (plural || singular + 's')}`;
}

// Tags that get their own indented line when formatting; everything else is
// treated as inline and left verbatim.
const HTML_BLOCK_TAGS = new Set(['html', 'head', 'body', 'title', 'meta', 'link', 'style', 'script', 'div', 'section', 'article', 'header', 'footer', 'nav', 'aside', 'main', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col', 'form', 'fieldset', 'legend', 'blockquote', 'hr', 'details', 'summary', 'figure', 'figcaption', 'address']);
// Elements with no closing tag, so an opening tag must not increase the indent.
const HTML_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
// Elements whose body is whitespace-sensitive and must be kept verbatim.
const HTML_RAW_TAGS = new Set(['pre', 'textarea', 'script', 'style']);

// Split HTML into tag/text/raw tokens. The scanner respects quoted attribute
// values (a '>' inside quotes does not end the tag), comments and doctypes,
// and captures raw-tag bodies verbatim.
function tokenizeHtml(html) {
    const tokens = [];
    let i = 0;
    let textStart = 0;
    const flushText = end => { if (end > textStart) tokens.push({ type: 'text', text: html.slice(textStart, end) }); };

    while (i < html.length) {
        if (html[i] !== '<' || !/[a-zA-Z\/!]/.test(html[i + 1] || '')) { i++; continue; }
        flushText(i);

        if (html.startsWith('<!--', i)) {
            const end = html.indexOf('-->', i + 4);
            const close = end === -1 ? html.length : end + 3;
            tokens.push({ type: 'tag', kind: 'comment', name: '', text: html.slice(i, close) });
            i = textStart = close;
            continue;
        }

        // Scan to the matching '>', ignoring any inside quoted attribute values.
        let j = i + 1;
        let quote = null;
        while (j < html.length && (quote !== null || html[j] !== '>')) {
            if (quote === null && (html[j] === '"' || html[j] === "'")) quote = html[j];
            else if (html[j] === quote) quote = null;
            j++;
        }
        const close = j < html.length ? j + 1 : html.length;
        const text = html.slice(i, close);
        const nameMatch = text.match(/^<\/?([a-zA-Z][a-zA-Z0-9-]*)/);
        const name = nameMatch ? nameMatch[1].toLowerCase() : '';
        const kind = text[1] === '!' ? 'doctype' : (text[1] === '/' ? 'close' : 'open');
        i = textStart = close;

        if (kind === 'open' && HTML_RAW_TAGS.has(name)) {
            const closeRegex = new RegExp(`</${name}\\s*>`, 'i');
            const m = closeRegex.exec(html.slice(i));
            const bodyEnd = m ? i + m.index : html.length;
            const rawClose = m ? bodyEnd + m[0].length : html.length;
            tokens.push({ type: 'raw', name, openTag: text, body: html.slice(i, bodyEnd), closeTag: m ? m[0] : '' });
            i = textStart = rawClose;
        } else {
            tokens.push({ type: 'tag', kind, name, text });
        }
    }
    flushText(html.length);
    return tokens;
}

// Conservative HTML pretty-printer for the source views: block-level tags get
// their own indented lines and inline runs are kept together, with newlines
// inside them collapsed to a space. Only whitespace that cannot affect
// rendering is changed — inline content is otherwise verbatim and raw-tag
// bodies (pre, textarea, script, style) are untouched — so the formatted
// markup renders identically to the original.
function formatHtml(html) {
    const out = [];
    let indent = 0;
    let line = '';
    const pushLine = () => {
        const trimmed = line.replace(/\s*\n\s*/g, ' ').trim();
        if (trimmed) out.push('  '.repeat(indent) + trimmed);
        line = '';
    };

    for (const tok of tokenizeHtml(html)) {
        if (tok.type === 'text') {
            line += tok.text;
        } else if (tok.type === 'raw') {
            pushLine();
            out.push('  '.repeat(indent) + tok.openTag + tok.body + tok.closeTag);
        } else if (HTML_BLOCK_TAGS.has(tok.name) || tok.kind === 'comment' || tok.kind === 'doctype') {
            pushLine();
            if (tok.kind === 'close') {
                indent = Math.max(0, indent - 1);
                out.push('  '.repeat(indent) + tok.text);
            } else {
                out.push('  '.repeat(indent) + tok.text);
                if (tok.kind === 'open' && !HTML_VOID_TAGS.has(tok.name)) indent++;
            }
        } else {
            line += tok.text;
        }
    }
    pushLine();
    return out.join('\n');
}

// Closing tags in rendered output that close nothing the output opened — a
// stray </div>. A browser parsing the whole page would let one close whatever
// is open around the output instead: the preview's own container, or Reporter's
// page, cutting the rest of the document loose. Each is reported with the text
// that follows it, which is how a reader finds the spot. Only the template's
// own elements count as open; void elements never are.
function strayClosingTags(html) {
    const open = [];
    const strays = [];
    let pending = [];
    const tokens = tokenizeHtml(html);
    tokens.forEach((tok, index) => {
        if (tok.type !== 'tag') return;
        if (tok.kind === 'open' && !HTML_VOID_TAGS.has(tok.name)) open.push(tok.name);
        else if (tok.kind === 'close') {
            const at = open.lastIndexOf(tok.name);
            if (at !== -1) open.length = at;
            else strays.push({ tag: tok.text, name: tok.name, index });
        }
    });
    for (const stray of strays) {
        const after = [];
        for (let i = stray.index + 1; i < tokens.length && after.join('').length < 60; i++) {
            const tok = tokens[i];
            if (tok.type === 'text') after.push(tok.text);
            else if (tok.type === 'tag' && (tok.kind === 'open' || tok.kind === 'close')) after.push(' ');
        }
        pending.push({ tag: stray.tag, name: stray.name, followedBy: snippetOf(decodeBasicEntities(after.join(''))).slice(0, 60) });
    }
    return pending;
}

function decodeBasicEntities(text) {
    return text.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}


// Renders run one at a time across the whole extension. Warnings are gathered
// in the module-level _currentWarnings, and a render awaits between templates,
// so two in flight at once — a preview refreshing on a keystroke while a test
// run is going, or two previews — would each collect the other's warnings.
let _renderQueue = Promise.resolve();

// Render a parsed template the way the HTML preview does, and hand back the
// output with the problems it raised: repeated field names and filter
// warnings, each located. A render error is thrown, not reported, so callers
// can decide what to show instead. Shared by the preview and the template
// tests, so a test sees exactly what the preview would.
//
// `options.mode` is 'edit' (the default: the field tags draw their controls)
// or 'view' (the document as it goes to the PDF; see fieldState).
//
// Reporter gives every field an answer: until the reader changes it,
// `fields.<name>` is 'false' for an optional, '0' for a choice and '' for an
// editor. The data only has the answers someone put in it, and which fields a
// template has is only known once it has rendered (a name can come from a
// variable, a tag can sit in a loop). So the render watches `fields`: if the
// template read a field its tags left unanswered, or went through them all, it
// is rendered again with those answers filled in. Most templates never read
// an unanswered field and render once.
//
// With `options.sources`, the result also has `annotated`: the output with
// each opening tag marked with the template position that made it (see
// annotateSources), for the preview to take a reader from the page to the line.
function renderWithDiagnostics(template, data, file, options = {}) {
    const mode = options.mode === 'view' ? 'view' : 'edit';
    const sources = options.sources === true;
    const run = async () => {
        const given = data ? data.fields : undefined;
        // Something other than an object under `fields` is left as it is.
        const watching = given === undefined || given === null || (typeof given === 'object' && !Array.isArray(given));
        let fields = watching ? Object.assign({}, given) : null;
        for (let pass = 0; ; pass++) {
            const tracker = { seen: new Map(), dupes: [], mode, fields, defaults: new Map(), missed: new Set(), listed: false };
            const scope = Object.assign({}, data, { _rlpTracker: tracker });
            if (watching) {
                scope.fields = new Proxy(fields, {
                    get(target, key, receiver) {
                        if (typeof key === 'string' && !(key in target)) tracker.missed.add(key);
                        return Reflect.get(target, key, receiver);
                    },
                    ownKeys(target) {
                        tracker.listed = true;
                        return Reflect.ownKeys(target);
                    }
                });
            }
            _currentWarnings = [];
            _mapping = sources ? [] : null;
            _lastSourceMap = null;
            try {
                const rendered = await liquidEngine.render(template, scope);
                const unanswered = watching ? Array.from(tracker.defaults).filter(([name]) => !(name in fields)) : [];
                if (pass < 3 && unanswered.length && (tracker.listed || unanswered.some(([name]) => tracker.missed.has(name)))) {
                    for (const [name, value] of unanswered) fields[name] = value;
                    continue;
                }
                const diagnostics = [];
                for (const name of tracker.dupes) {
                    diagnostics.push(duplicateNameDiagnostic(name, tracker.seen.get(name) || [], file));
                }
                for (const warning of _currentWarnings) {
                    diagnostics.push(diagnostic('warning', 'Warning', warning.message, file, warning.location));
                }
                if (!sources) return { rendered, diagnostics };
                let annotated = rendered;
                try {
                    annotated = annotateSources(rendered, _lastSourceMap);
                } catch (err) {
                    // A page that can't be traced to the template is still shown.
                }
                return { rendered, diagnostics, annotated };
            } finally {
                _currentWarnings = null;
                _mapping = null;
                _lastSourceMap = null;
            }
        }
    };
    const next = _renderQueue.then(run, run);
    _renderQueue = next.catch(() => { });
    return next;
}

// One row of the problems pane: what went wrong and, wherever we can work it
// out, which file, line and column to send the reader to. `location` is the
// {line, col, snippet} shape produced by tokenLocation.
function diagnostic(severity, title, message, file, location) {
    return Object.assign(
        { severity, title, message, file: file || null, line: null, col: null, snippet: '' },
        location || {}
    );
}

// A diagnostic from a LiquidJS error. Parse, tokenization and render errors all
// carry the token they failed on, which is the position the reader wants.
function liquidDiagnostic(title, err, file) {
    const real = innermostLocated(err);
    return diagnostic('error', title, cleanLiquidMessage(real.message), file, tokenLocation(real.token));
}

// LiquidJS wraps an error from inside a block tag (an `if`, a `for`, an
// `optional`...) in one that points at the block's opening tag, keeping the real
// one as `originalError`; a block inside a block wraps it again. The real
// error's position is the one worth showing: for a mistake two hundred lines
// into an `if`, the `if` is somewhere else entirely. An error with no
// position of its own further in (a plain JavaScript error, say) is left as it was.
function innermostLocated(err) {
    let found = err;
    for (let inner = err.originalError; inner; inner = inner.originalError) {
        if (inner.token && typeof inner.token.line === 'number') found = inner;
    }
    return found;
}

// LiquidJS appends ", file:…, line:N, col:M" to its messages. The pane shows
// that position as a link of its own, so it is stripped from the prose rather
// than repeated in it.
function cleanLiquidMessage(message) {
    return String(message).replace(/,\s*(?:file:[^,]*,\s*)?line:\d+,\s*col:\d+\s*$/, '');
}

// A diagnostic from a failed JSON.parse of the data file. JSON.parse reports
// the position inside the message text and the wording varies by Node version:
// newer ones give "(line 3 column 5)", older ones only a character offset.
// Both are turned into a real position, and the trailing position prose — now
// shown properly — is trimmed off the message.
function jsonDiagnostic(title, err, text, file) {
    const message = String(err.message);
    const lineColumn = /line (\d+) column (\d+)/.exec(message);
    const position = /position (\d+)/.exec(message);
    let line = null;
    let col = null;
    if (lineColumn) {
        line = Number(lineColumn[1]);
        col = Number(lineColumn[2]);
    } else if (position) {
        const before = text.slice(0, Number(position[1])).split('\n');
        line = before.length;
        col = before[before.length - 1].length + 1;
    }
    const location = line
        ? { line, col, snippet: snippetOf(text.split('\n')[line - 1] || '') }
        : null;
    return diagnostic('error', title, message.replace(/\s*in JSON at position \d+.*$/, ''), file, location);
}

// Reporter keys the writer's answers by field name, so a repeated name silently
// ties two fields together. Point at the repeat itself and name the line it
// collides with, rather than listing the names and leaving the hunt to the
// reader.
function duplicateNameDiagnostic(name, uses, file) {
    const located = uses.filter(use => use && typeof use.line === 'number');
    const first = located[0];
    const repeat = located.find(use => use.line !== first.line || use.col !== first.col) || first;
    // Every use from one tag: a loop repeating it, each time with this name.
    const oneTag = first && located.length === uses.length && repeat === first;
    const variables = [...new Set(uses.map(use => use && use.via).filter(Boolean))];
    let where = first && repeat !== first ? ` It is first used on line ${first.line}.` : '';
    let from = variables.length ? ` The name comes from ${variables.join(' and ')}.` : '';
    if (oneTag && variables.length) {
        // Named per item, but the items gave the same name: the data, or
        // what the name is worked out from, repeats.
        where = ` The same tag, repeated as in a loop, named a field from ${variables[0]} each time, and it was \u201c${name}\u201d each time: make it different for each item.`;
        from = '';
    } else if (oneTag) {
        where = ' The same tag gives it to a field each time it is repeated, as in a loop: name it per item, such as from the item\u2019s id.';
    }
    return diagnostic(
        'error',
        'Duplicate field name',
        `“${name}” is used ${pluralize(uses.length, 'time')} — every field needs its own name.${where}${from}`,
        file,
        repeat ? { line: repeat.line, col: repeat.col, snippet: repeat.snippet } : null
    );
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// Parse and render template text for a test case. Never throws: a template
// that fails to parse or render comes back with no html and the located error
// among its diagnostics.
async function renderForTest(text, data, file, options = {}) {
    let template;
    try {
        template = liquidEngine.parse(text);
    } catch (err) {
        return { html: null, diagnostics: [liquidDiagnostic('Template error', err, file)] };
    }
    try {
        const { rendered, diagnostics } = await renderWithDiagnostics(template, data, file, options);
        return { html: rendered, diagnostics };
    } catch (err) {
        return { html: null, diagnostics: [liquidDiagnostic('Render error', err, file)] };
    }
}

module.exports = {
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
    annotateSources,
    stripSources,
    diagnostic,
    liquidDiagnostic,
    cleanLiquidMessage,
    jsonDiagnostic,
    duplicateNameDiagnostic,
    escapeHtml,
    renderForTest
};
