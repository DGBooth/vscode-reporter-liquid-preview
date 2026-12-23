# Changelog

Every release of Reporter Liquid Preview. Merging a version bump into `main`
tags it `v<version>` and publishes a GitHub release with the `.vsix` and this
version's notes (see [Releasing](README.md#releasing)).

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Changes that haven't been released yet are listed under Unreleased.
Versions before 1.2.0 were written up from the commit history after the fact.
Their tags were added then too: each marks the commit that built the final
`.vsix` published under that version number, and its notes describe that
build. Early versions were sometimes rebuilt with new changes after the
version bump, so a version can include work committed before its bump.

## [Unreleased]

## [1.21.1] - 2026-12-23

### Fixed
- The CSS inspector said a stylesheet couldn't be read when the template links it itself (`<link href="universal.css">`) and the preview had loaded and listed the same file. It now only names stylesheets whose rules really are missing, as the template writes them.

## [1.21.0] - 2026-12-23

### Added
- **CSS inspector** in the HTML preview, for finding out why part of a page looks as it does: with the **Inspect On Hover** setting (`reporterLiquidPreview.inspectOnHover`, off by default) on, pointing at the page in the Edit or PDF preview tab shows the element's name and size, the borders it's really drawn with, and the CSS rules that affect it, with the file each is in and what's overridden struck out. Turning the setting on or off changes open previews straight away.

## [1.20.0] - 2026-12-17

### Added
- **Go to template** in the HTML preview's toolbar: like the element picker in a browser's developer tools, point at part of the page in the Edit or PDF preview tab to see the template line that made it, and click to go there in the editor. Markup written in the template goes to its exact line and column; what a tag, filter or `{{ }}` put on the page goes to that tag. The page is only marked with lines while it's on, and the template's own output is unchanged by it.

### Changed
- The HTML preview is much faster on long templates, and several open previews no longer slow each other down:
  - Only previews in view are refreshed: a preview tab behind another one is refreshed when it's shown again.
  - Typing refreshes a preview when you pause (150ms), or once a second during a long burst, instead of rendering back to back for every key, which also kept other extensions waiting.
  - The PDF preview's document and the HTML source are only built while their tab is showing. Building both on every edit, for tabs nobody was looking at, was most of a refresh, and they made up most of the page sent to the preview.
  - The `money` filter renders many times faster. It was most of the render time of a report that uses it in a loop.
  - The PDF preview's ruler no longer re-reads the whole page's settings on every pointer move.
- The PDF preview's ruler is off until you tick **Ruler** in the page settings panel, so it isn't in the way when you're only reading the pages.

### Fixed
- Switching between the Edit and HTML source tabs on a long template could freeze the preview for half a minute or more while Chromium laid the source out. It now takes a fraction of a second.

## [1.19.0] - 2026-11-25

### Added
- A **Page settings** panel in the PDF preview, to match the pages to a PDF from production without the code that converts them: page size, orientation, layout width, margins, header and footer heights, CSS media and the two fit options. A change pages the view again straight away, docked beside the pages so none of a page is hidden, and the toolbar marks the page "trying, not saved" until **Save to workspace settings** writes the changed values to `.vscode/settings.json` (or **Revert** drops them). The panel shows the scale they come to and how much of the layout each page holds.

- The PDF preview pages a template on the page its **`definition.json`** sets, as Reporter does: `select.widthPoints` × `select.heightPoints`, and `select.header.*` and `select.footer.*` (enabled, height, display on the first page), with Reporter's defaults (595 × 842, no bands) for what it leaves out. These win over the workspace's page settings for that template; the rest (layout width, margins, CSS media) still come from the workspace. The toolbar adds "page from definition.json", the page settings panel says which values come from it and doesn't save them, and saving the `definition.json` pages the preview again. A header or footer it enables with no height is SelectPdf's own default height (45pt and 35pt), which is how production pages them, rather than the 0 Reporter's docs give. A `definition.json` with a byte-order mark, comments or trailing commas is read; one that can't be is a warning in the Problems panel and the toolbar, rather than quietly ignored, and the panel says where it looked when there's none.

- Two settings for where Reporter's engine pages differently from Chromium, found against a production PDF, each in the page settings panel: **Keep 2 lines together at a break** (`selectPdf.keepLinesTogether`, on by default; off breaks as production does, leaving a single line alone at the top of a page when that's what fits) and **Use @page side margins** (`selectPdf.pageMarginSides`, off by default; on lays the text out in the column between the CSS's `@page` left and right margins, at the same scale, as production does). The status says the side margins it applied. With them, anything wider than the column (a section fixed at 1024px) is fitted into it, as production does, and the status names it.
- **Text spacing** in the page settings panel (`selectPdf.textSpacing`, px, 0 by default): extra letter spacing that calibrates for production's engine setting text a few percent wider than Chromium, so long lines wrap at the same words. Not a SelectPdf option; tune it last, once the page, margins and column match.
- A **ruler** in the PDF preview: hovering over a page shows the pointer's distance from its top and left edges in inches and points, with a guide line, to measure the preview as a production PDF is measured.
- The PDF preview's status names content wider than the layout, which is cut off at the page's edge and doesn't re-wrap to a narrower column: the outermost elements too wide, their width, and the CSS rule or attribute that sets it.

### Changed
- The page settings panel describes the page plainly: the page size, what comes off it (margins, header, footer), and the content area left, so a content area smaller than the page isn't mistaken for the wrong page size.
- The PDF preview's toolbar says `1024px layout at 78% on the page` where it said `1024px at 78%`, which read like a zoom level. It's how much the layout is shrunk onto the page.

## [1.18.2] - 2026-11-13

### Fixed
- Duplicate field names are now found among fields named by variables, which before had no name to compare: a variable's value clashing with another field's name, a loop giving every item's field the same name, and items in the data giving the same one. The message says which variable the name came from, and when one tag repeated by a loop is the cause, says so and what to change, rather than "first used on line" its own line.
- A field named by a variable the template sets (with `assign` or `capture`, or a loop's item, as in `{% choice protectionName %}` inside a loop over provisions) had no name, because the name was looked for in the data only. A choice's radio buttons then weren't one group, so choosing one option didn't clear the other, its answer couldn't be kept, and `fields.<name>` had nothing to read. Names are now looked up as Liquid looks up any value, dotted paths (`provision.urn`) included, so each such field has its own name, and a choice's value is under `fields`, from `"0"` for the first option. A name that still comes out empty is now a warning in the Problems panel rather than a silent failure.
- What's between `{% editor %}` and `{% endeditor %}` was ignored, so the box showed empty; in Reporter it's the box's starting text. It's now in the box, for the adviser to keep or change, and is the field's value until they do: `fields.<name>` reads it, and the PDF preview shows it. It can use data (`{{ client.name }}`), and is trimmed, so the multi-line layout of the editor snippet adds no line break. An answer, even an empty one, replaces it. The template spec shows it inside the fill-in box, as typed text, apart from a placeholder's greyed-out text.

## [1.18.1] - 2026-11-13

### Fixed
- An `optional`'s or an `editor`'s `title` was ignored in the previews; Reporter shows it as a heading above the field. It's now shown there, as a choice's title already was, while the field is being answered, and, like a choice's, never in the finished document. The template spec labels a fill-in by its title, with its placeholder in the box. `title` is offered in completions for both, and an `optional` snippet includes it.

## [1.18.0] - 2026-11-09

### Added
- The HTML preview's fields can be answered, as in Reporter's edit mode. On the **Edit** tab, ticking an optional part, picking a choice or typing in an editor renders the page again with that answer, so `fields.<name>` and anything decided by it follow. Answers given in the preview are laid over the data file's `fields` and can be reset; the data file isn't changed.
- The **PDF preview** tab (the SelectPdf pages view) pages the document as it is read, with the answers applied and without the fields' controls, which is what the PDF is made from.

### Changed
- The HTML preview's views are tabs (**Edit**, **PDF preview**, **HTML source**) in place of the "Show HTML source" and "SelectPdf pages" checkboxes.
- An unanswered field reads as Reporter gives it: `fields.<name>` is `false` for an optional, `0` for a choice and empty for an editor, where it used to be missing. A template that tests `fields.x == 'false'`, or prints a field, with no answer in the data now renders as it does in Reporter; a test whose expected output relied on the old behaviour will show the difference.
- Scripts in a template's output no longer run in the HTML preview, the template spec or the SelectPdf pages view. They used to run when a preview first opened (but not after an edit), with the preview's own access to the workspace, and one that asked for the VS Code API stopped the preview's own buttons working. The previews now carry a Content-Security-Policy that allows only the extension's scripts. Images, fonts and stylesheets load from the workspace, `https:` and `data:` only.
- SelectPdf pages loads only the sheets near the part of the panel in view, rather than a copy of the whole document for every page, and lets them go when the view is turned off.
- Typing faster than a preview can render no longer queues a render for every key: edits made while one is waiting share it.
- Open previews pick up a saved change to `universal.css` or a `css/` stylesheet without being reopened.
- VS Code 1.78 or newer is required. The previews have relied on CSS `:has()` for some time, which older versions don't have.

### Fixed
- SelectPdf pages: fonts and images a workspace stylesheet refers to by a relative `url(...)` are found, as they are in the rendered view. A missing font changed where lines wrap and so where pages end.
- A plain-text preview tab restored from an earlier session says so instead of failing, and closing a plain-text preview no longer leaves its template and data in memory.
- SelectPdf pages: a table row that doesn't fit on the page is broken inside, each cell between its own lines, as Chromium breaks it. It was moved to the next page whole, which put every later page break in the wrong place for tables with long cells.
- SelectPdf pages: a forced page break on a heading that follows text inside the same element no longer also breaks before that text.
- SelectPdf pages: in justified text, the last line on a page stays justified when the paragraph carries on over the page.
- SelectPdf pages: a table header repeated on a later page (print media) keeps the styling given to it by rules such as `thead th`.

## [1.17.0] - 2026-11-06

### Added
- **SelectPdf pages** in the HTML preview: a toolbar checkbox that shows the document as SelectPdf will page it. The document is laid out at SelectPdf's web page width, scaled onto the page and split where Chromium would split it, honouring forced breaks, `break-inside: avoid`, orphans and widows. With print media, `@media print` styles apply and table headers repeat. The page, margins, header and footer bands, width and media type come from the new `reporterLiquidPreview.selectPdf.*` settings, named after SelectPdf's `HtmlToPdfOptions`.

## [1.16.0] - 2026-11-05

### Changed
- The Full HTML Preview is now a **template spec**: the template written out for document owners to check and to ask for changes against, and laid out to print to PDF. The old view nested a coloured box inside a box for every block, which on a large report became unreadable, broke sentences in two wherever a word depended on a condition, and pushed conditional table rows out of their tables. Now:
  - every part that can vary has a **reference** (R4.2 for a rule's branch, L2 a repeat, C1.1 a choice's option, O3 optional, E1 a fill-in), shown in the margin with its condition in plain words;
  - a word or phrase that varies inside a sentence is bracketed in place, "[R3.1 her / R3.2 him]", and table rows and cells are marked without leaving their table;
  - a **cover** with the document's version as the template sets it (`SRVersion`, `NALVersion`, `CTPVersion` or the like), a fingerprint of the template's text that changes with any edit, a summary, a key and contents from the document's headings;
  - a **checklist** of every reference with its condition, the text it shows, its Liquid and line, and a column to tick and comment in;
  - **how values are worked out**: every value set with `assign` or `capture` that decides something or is shown, with each place it's set and the conditions around it, so logic spread over loops and assigns can be followed;
  - **Export to share or print…** saves it as one `.html` file with the template's stylesheets, to print or save as a PDF from a browser. It replaces Show HTML source;
  - clicking a reference in the panel goes to its line in the template.
  - author notes don't count as something the reader sees, so a block holding only notes and logic is left out of the document, and its notes are shown against it in the checklist. Two or more notes in a row with nothing shown between them collapse into one line, "3 author notes", that opens to show them.
  - a note between a table's rows or cells is shown at the top of the next cell, so a note labelling each row stays with its row instead of being pushed out in front of the table.

## [1.15.0] - 2026-10-15

### Added
- `{% echo value | filter %}`, which is `{{ value | filter }}`. Reporter accepts it, but a template using it failed to preview with `tag echo not found`, because the rendering engine (LiquidJS 8) only gained the tag in version 10. Values, filters and their warnings behave as they do in `{{ }}`, and a problem in one is located at the `echo`. The Full HTML Preview shows it as a data value, where before it vanished. It's offered in completions and coloured as a tag. The multi-line `{% liquid %}` tag, which came in the same LiquidJS version, is not supported yet.

### Fixed
- An error inside a block tag (`if`, `for`, `optional`, `choice`, `editor`) was reported at the block's opening tag, which could be hundreds of lines from the mistake, with the real position left in the message as text: `tag echo not found, line:245, col:202` under a link to line 244. LiquidJS wraps an error from inside a block in one that points at the block, keeping the real one inside. The Problems pane, the editor squiggle and the link now point at the real position, whatever depth of blocks it's in, and the message no longer carries the position as text.

## [1.14.0] - 2026-10-09

### Fixed
- Typing `{%- else` (or any tag) quickly left `{%- else}`, with no ` %`. The extension added the closing ` %}` after a short wait and gave up if you had typed anything more in that time, which at normal typing speed you almost always had: 1.13.0 made this worse, by also giving up on any further keystroke. Tags now open with VS Code's own auto-closing (`{%` gives `{% %}`, `{{` gives `{{ }}`), which happens as you type, at any speed. What the extension still does, it does once you stop typing and from the line as it is then, not from the keystroke that asked: removing the extra `%}` left by typing one yourself, adding a block tag's end tag, and adding an HTML element's closing tag. A tag typed before other text on the line now opens too (`<` joins the characters VS Code closes before).
- A block tag whose line was mid-typing, such as `{%- optional "x"` with the quote just paired, could miss its end tag. It now waits and tries again.

### Added
- Settings to narrow the `.json` files offered as data, for a repository with a lot of `.json` that isn't crawl results. `reporterLiquidPreview.dataFolders` limits where data is looked for, to folders or globs from the workspace folder. `reporterLiquidPreview.dataLinks` ties a template to its data by name: `{ "template": "non-advised-letter.liquid", "data": "NAL-*.json" }` offers that template only the `NAL-` files, with **Show all data files…** at the end for anything else. They apply to the preview's data pick and to **Create Tests from Data Files…**, which now share one list. Neither is needed; without them, everything that could be data is offered as before. `package.json`, `tsconfig.json`, test suites, `node_modules` and `.vscode` are no longer offered in the preview's pick (the tests pick already left most of them out). The picks show paths from the workspace folder, not the whole path.
- `test/real-editor`: a check that types into a real VS Code (code-server) at several speeds, run by hand. The unit tests can't show what typing speed does.

## [1.13.0] - 2026-10-07

### Added
- End tags in completions, ranked by where you are in the template. Inside an `if` the list starts with `endif`, then `else` and `elsif`; inside a loop, `endfor`, `else`, `break` and `continue`; inside a `case`, `endcase`, `when` and `else`; inside a `choice`, `endchoice` and `or`. Nested blocks offer the innermost first. Typing `{%- end` offers only the ends of the blocks you're in, each saying which tag it ends and its line. Inside a `comment` or `raw` block, the one tag offered ends it. Before this, no end tag was offered at all, and `else`, `elsif`, `when` and `or` sat in the same list as the tags that start something.

### Fixed
- The `%}` added after `{%-` could be silently skipped: the extension waited 10 ms for the editor to settle and gave up if the document had changed at all in that time, which left only the editor's own `}`, as in `{%- endif}`. It now gives up only if the line itself changed before the cursor, and reads what follows the cursor afresh, so a `%}` added meanwhile by something else isn't doubled.

## [1.12.0] - 2026-10-06

### Changed
- `optional`, `editor` and `choice` (and `or` inside a choice) complete over several lines, as in a formatted template: what's inside each on its own indented line, and each choice option on its own. Starting one as you type (`{%- optional `) gives the same, and Tab goes to the content line. Liquid's own tags still complete on one line. Format Document keeps this layout.

## [1.11.3] - 2026-10-02

### Changed
- The README describes the extension as it is now: an overview and a getting-started section at the top, Reporter's tags with their options and how answers are given in data, a settings and shortcuts reference, a map of the source, and credits that say what came from the original Shopify Liquid Preview and what the extension uses from Shopify and Microsoft. The command-line example pins the current version.
- The extension's description and categories in VS Code's Extensions view match what it does.
- A LICENSE file with the MIT licence the original Shopify Liquid Preview declared in its README, and its copyright notice alongside this fork's. Neither project had the file before, so the licence's own condition, that its notice travels with the code, wasn't met.

## [1.11.2] - 2026-10-01

### Fixed
- Starting a block tag adds its end tag. Typing `{%- if ` now gives `{%- if │ %}{%- endif %}`: type the condition, then Tab goes between the tags. In 1.11.1 the end tag only came when you typed the closing `%}` yourself, which the added `%}` meant you never did.

## [1.11.1] - 2026-10-01

### Fixed
- Typing `{%-` (or `{% `) now adds the tag's ` %}` after the cursor; 1.11.0 left `{%-}`. Typing the `%}` yourself types over the one added, so typing a whole tag gives what you typed, and finishing a block tag adds its end tag.
- Closing as you type could do nothing at all: the extension looked for the cursor before the editor had moved it. It now looks once it has, as VS Code's own HTML tag closing does.

## [1.11.0] - 2026-10-01

### Added
- Liquid and HTML editing support for `.liquid` files, so Shopify Liquid isn't needed. If it's installed, you're offered a link to disable it, once.
  - Colouring for Liquid and HTML together, in attributes, `<style>` and `<script>` too, with Reporter's tags coloured as such.
  - Completions: Liquid tags (block tags with their end tags), filters with what they do, and field names from the data the template is used with. Fields are read from open previews' data files and the template's test cases, including inside `{% for %}` loops. Also `fields.` names from the template's own Reporter tags, Reporter tags' options, and HTML tags and attributes.
  - Closing as you type: a block tag's `%}` adds its end tag, and an element's `>` adds its closing tag (`reporterLiquidPreview.autoClose`).
  - Indentation that follows HTML elements and Liquid blocks.
- **Format Document** for templates, using Shopify's Liquid formatter for Prettier taught Reporter's tags. Liquid tags on their own line get `{%-`. Before anything is applied, the template is rendered before and after with every set of data it's used with, and with none. If the page would change, nothing is applied and you're told where. A `{%-` that would remove a space the page needs is left out. `reporterLiquidPreview.format.printWidth` sets where lines wrap.

## [1.10.0] - 2026-09-28

### Added
- **Find it by its text**: when a section of a template is removed, checks that find their part by position ("the 4th paragraph") shift onto the next part down and fail. The report now spots these. If the text a failed check expects is still on the page, it says so and offers **Find it by its text**, which changes the check to look for that text anywhere on the page. **Find all N by their text** on the test fixes every shifted check at once. **Accept new result** is still offered but comes second: accepting a shifted check records its neighbour's text.

### Changed
- For a part the builder can only find by position, such as a paragraph with no class or id, the first offer is now *The page shows "…"*, which doesn't depend on where it is. The position-based offers remain, labelled as found by position.

## [1.9.0] - 2026-09-25

### Fixed
- Row checks saved from the test builder in 1.8.0 lost their `"row"`, so they were written as just a name and a text and could never pass (the report said "text" needs a "selector" or "row"). **Rebuild any check you created or accepted with 1.8.0.** The fields a saved check keeps now come from the same list the runner reads, and a new test saves every kind of check the builder offers and runs it from the suite file.

### Added
- **Just this table**: when a row label repeats across tables, the builder's first offer checks the cell you clicked in its own table. The table is named by its class, or else by another row label only it has, e.g. `{ "tableWith": "Crystallisation amount", "row": "Plan name", … }`. Either survives tables being added above. Only with neither does it use the table's position, and the offer says it will break if tables are added.

## [1.8.0] - 2026-09-25

### Added
- Row checks: `"row": "Plan name"` finds a table row by its label (its first cell's text, trailing colon ignored) and checks the cell beside it. A check found this way survives a table being added above it or a row being inserted, where one found by position ("2nd row, 2nd cell") starts matching two cells and fails. A repeated label can be read as a list or counted: *"There are 3 'Plan name' rows"* checks that a loop ran once per item without depending on the layout. A `selector` alongside narrows where to look.
- The test builder offers row checks first when you click a value cell beside its row's label. It doesn't also offer the position-based versions, which break when a table is added above.

### Fixed
- **Accept new result** is only offered where accepting would work. A check whose target now matches two elements has no single new value, so it shows only **Remove check**.

## [1.7.1] - 2026-09-24

### Fixed
- **There are N of these** in the test builder counts the clicked element's own family, so it can check that a loop ran once per item (three recommendations, three recommendation tables). It used to count by position alone, which on a typical report counted every table at that level, a plans table included. That check could stay green while a recommendation went missing. It now groups by the element's class, then by a repeated container with a class around it, and only then by position. Checks built before this keep their saved selectors; rebuild any count check whose name doesn't say *like this*.
- The builder tries selectors on the output as the test runner reads it, on its own. Tried in place, inside the preview's container (a `<div>`), a selector like `div > table` also matched tables at the top of the output, so counts and picks could include elements the runner never sees.

## [1.7.0] - 2026-09-24

### Added
- The extension keeps itself up to date from GitHub releases. Once a day it checks for a newer release and offers **Install**, **What's new** or **Skip this version**. **Install** downloads the release's `.vsix`, checks its SHA-256 fingerprint against the one GitHub publishes, installs it and offers to reload. **Reporter Liquid: Check for Updates** checks on demand, and the `reporterLiquidPreview.checkForUpdates` setting turns the daily check off. Earlier versions can't update themselves, so install 1.7.0 by hand once.

## [1.6.0] - 2026-09-24

### Added
- Edit an existing test: **Edit test** in the report, or the **Test** picker in the builder, opens a test with its checks. Add checks by clicking the page, remove them, or reorder them with ↑ / ↓, then **Save changes** to update the test in place. Only checks added while editing have to pass before saving, so a test with a failing check can still be reordered or trimmed.
- **Accept new result** on a failed check in the report updates just that check to expect what the page shows now, after a confirmation saying exactly what changes. The check's name is updated where it quoted the old value. Checks that look for a phrase have no single new value, so they offer **Remove check** instead, which every failed check has.

### Changed
- The builder's notices use the panel's own colours with a coloured edge, so they're readable in any theme.

## [1.5.3] - 2026-09-24

### Fixed
- A failing case in the report now lists all its checks, passed ones included, in order. Before, **Show failures only** also hid the checks that passed inside a failing case, so you saw a failure without the checks around it that still held.
- The report opens showing everything. **Show failures only** starts off and hides only cases and suites that passed. Failing cases are still expanded and marked, so they stand out.

## [1.5.2] - 2026-09-24

### Fixed
- A stray closing tag in the output (such as an extra `</div>`) no longer breaks the HTML preview. On first load it closed the preview's own container, so everything after it fell out of its section and out of the test builder's reach. After an edit the same template looked different again. The preview now displays the output parsed as the template tests parse it, so first load, edits, the builder and the checks all see the same structure.

### Added
- The problems pane warns about **Unbalanced HTML**: each closing tag that closes nothing the output opened, with the text that follows it. Reporter may render such a tag differently from the preview, so it's worth removing from the template.

## [1.5.1] - 2026-09-24

### Fixed
- The test builder's closed panel no longer covers the right of the HTML preview. In 1.5.0 it still took its 340px, showing as a black bar in dark themes over the page and the **Create test…** button.
- The builder panel's text follows the theme's panel colours, so it can't end up dark on dark.

## [1.5.0] - 2026-09-24

### Added
- Checks: small, named tests within a case. Each targets part of the output with a CSS selector and checks its text, how many elements match, whether any exist, what their text contains, or their attributes. Each passes or fails on its own, with a message saying what was found. Checks appear in the report, as children of their case in the Testing view, and as separate JUnit test cases from `liquid-test`.
- The output is parsed with parse5, following the same HTML rules as browsers and in the same place the preview puts it (inside a `<div>`), so selectors see the structure the preview shows. The parser only loads when a case has checks.
- **Create test…** in the HTML preview opens a test builder: click part of the page and choose what should be true about it in plain words ("It reads exactly…", "There are 3 of these", "It is ticked"). The builder writes the checks, preferring stable names such as Reporter's field ids over positions. Before saving it re-renders the page and runs every check, and refuses to save any that don't pass. A whole-page snapshot is an option rather than the default.

### Changed
- **Create test…** replaces **Save as test…**, which could only save a whole-page snapshot. The builder offers the same snapshot as an option.
- Several tests can now be built from the same data file.

## [1.4.0] - 2026-09-23

### Added
- `liquid-test`, a command-line runner for template tests, for CI. It runs the same suites through the same engine as the editor. It writes an HTML report (`--report`) and JUnit XML (`--junit`), and can accept actual output (`--update`). It exits non-zero on any failure, and also when it finds no suites.

### Changed
- The rendering engine moved from `extension.js` into `engine.js`, which doesn't depend on VS Code, so the editor and the runner can't drift apart.

## [1.3.0] - 2026-09-23

### Added
- **Save as test…** in the HTML preview toolbar turns the template and data file on screen into a test case, with the output shown as its expected output.
- **Reporter Liquid: Create Tests from Data Files…** (also on the right-click menu of `.liquid` files) makes one test case per chosen data file.
- Before anything is saved, cases that fail to render or repeat a field name are left out. Output with filter warnings is only kept if you allow warnings for it. Unsaved template or data edits are saved first.

## [1.2.0] - 2026-09-23

### Added
- Template tests: `*.liquidtest.json` suites render templates against known data and check the output against an expected file, text it must or must not contain, and any problems the preview would report.
- **Reporter Liquid: Run Template Tests** and a report panel: result per case, line diffs, clickable locations, a failures-only filter, and **Save report…** as standalone HTML.
- **Accept Actual Output as Expected** to create or update expected files.
- Suites and cases appear in VS Code's Testing view on VS Code 1.59 or newer, with a diff view for changed output.
- Completion and validation in `*.liquidtest.json` files.

### Fixed
- Renders now run one at a time, so two previews (or a preview and a test run) can't record each other's warnings.

## [1.1.20] - 2026-09-03

### Added
- `npm run check:package` checks that the committed `.vsix` is built from the source.

## [1.1.19] - 2026-09-03

### Added
- A test suite for the preview and its problems panel, run on every push.

## [1.1.18] - 2026-09-03

### Changed
- Every problem in the preview says where it is: a clickable file, line and column, and the offending source. The same problems appear in VS Code's Problems panel and as squiggles in the editor.

## [1.1.17] - 2026-09-03

### Fixed
- An unbalanced block no longer swallows the rest of the document in the Full HTML Preview.

## [1.1.16] - 2026-07-14

### Changed
- `markdownify` output has its outer margins trimmed, to match Reporter.

## [1.1.15] - 2026-07-14

### Added
- `markdownify` filter.

## [1.1.14] - 2026-07-09

### Changed
- `json` filter output is pretty-printed by default.

## [1.1.13] - 2026-07-09

### Added
- `json` filter, matching the LiquidJS built-in.

## [1.1.12] - 2026-07-03

### Changed
- README covers the new preview features, and the package is slimmer.

## [1.1.11] - 2026-07-03

### Changed
- The HTML source views are rendered like the VS Code editor.

## [1.1.10] - 2026-07-03

### Changed
- The preview toolbar floats, and scroll position is kept in sync across views.

## [1.1.9] - 2026-07-03

### Fixed
- Malformed template HTML can no longer break the preview's own UI.

## [1.1.8] - 2026-07-03

### Changed
- The HTML source views are pretty-printed.

## [1.1.7] - 2026-07-03

### Changed
- Edits patch the preview in place instead of reloading it.

## [1.1.6] - 2026-07-03

### Changed
- The HTML source view follows VS Code's dark or light theme.

## [1.1.5] - 2026-07-03

### Changed
- Preview panels stay alive when their tab is hidden.

## [1.1.4] - 2026-07-03

### Added
- **Show HTML source** toggle in the regular HTML preview.

## [1.1.3] - 2026-07-03

### Added
- **Show HTML source** toggle in the Full HTML Preview, for publishing the output elsewhere.

## [1.1.2] - 2026-07-03

### Added
- A toggle to hide author notes in the Full HTML Preview.

## [1.1.1] - 2026-07-03

### Changed
- Logic-only blocks are hidden from the Full HTML Preview.

## [1.1.0] - 2026-07-02

### Changed
- The Full HTML Preview is rewritten as a readable view of the document's options.

## [1.0.7] - 2026-06-09

### Fixed
- Packaging no longer drops liquidjs from the extension. Without it, activation failed and every command reported "command not found". Earlier builds had to be rebuilt by hand to include it.

## [1.0.6] - 2026-06-09

### Added
- `sort` and `sort_natural` overrides with null-safe sorting and property-key support.

### Changed
- Unchecked optional blocks and unselected choices are shown again (reverts 1.0.5).

## [1.0.5] - 2026-04-30

### Changed
- Unchecked optional blocks and unselected choices are hidden, to match Reporter.

## [1.0.4] - 2026-04-28

### Changed
- Warnings are grouped under one header, with clearer messages.

## [1.0.3] - 2026-04-28

### Changed
- `where` on a missing variable is a warning, not a blocking error.

## [1.0.2] - 2026-04-28

### Changed
- `slice` on a missing variable is a warning, not a blocking error.

### Fixed
- The package includes liquidjs, which the extension needs to run.

## [1.0.1] - 2026-04-27

### Changed
- No changes from the final 1.0.0 build; the same code under a new version number.

## [1.0.0] - 2026-04-23

### Added
- Duplicate field name detection in the HTML preview.
- Styling for editor, optional and choice output in the HTML preview, with each choice option boxed.

### Fixed
- `money` adds comma separators to numbers of 1,000 or more.

## [0.9.0] - 2026-03-24

### Added
- First release as Reporter Liquid Preview.
- HTML preview in a webview. Errors are shown in a pane below the last successful render.
- Full HTML Preview: the template with its CSS, and Liquid constructs shown as styled boxes, including the `optional`, `editor` and `choice` tags.
- `money` filter.
