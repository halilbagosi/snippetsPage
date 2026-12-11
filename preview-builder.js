// The share page's preview engine: a JavaScript port of the app's
// WebPreviewHTMLBuilder (Sources/Snippets/Features/Preview/), so a shared
// snippet previews in the browser the way it does in Snippets.
//
// It must stay byte-for-byte equivalent to the Swift builder:
// WebPreviewBuilderParityTests runs this file in JavaScriptCore against the
// Swift builder over a corpus of snippets, and fails on any difference. Change
// the two together.
//
// Pure string -> string, no DOM, so it runs in JavaScriptCore too.
(function (root) {
  "use strict";

  // MARK: Helpers mirroring Foundation

  // JSONEncoder's string literal: like JSON.stringify, but "/" is escaped so
  // "</script>" can never close the tag it sits in.
  function jsonLiteral(s) {
    return JSON.stringify(String(s)).replace(/\//g, "\\/");
  }

  // Swift's `"\(Double)"`: whole numbers keep a ".0", exponents have at least
  // two digits.
  function swiftDouble(x) {
    if (!isFinite(x)) return x > 0 ? "inf" : x < 0 ? "-inf" : "nan";
    if (Number.isInteger(x) && Math.abs(x) < 1e16) return x.toFixed(1);
    var s = String(x);
    if (s.indexOf("e") >= 0) {
      var parts = s.split("e"), mantissa = parts[0], exp = parts[1];
      var sign = exp[0] === "-" ? "-" : "+";
      var digits = exp.replace(/^[+-]/, "");
      if (digits.length < 2) digits = "0" + digits;
      if (mantissa.indexOf(".") < 0) mantissa += "";
      return mantissa + "e" + sign + digits;
    }
    return s;
  }

  // Swift `Double(String)`: nil (here NaN) for anything that isn't a number.
  function parseSwiftDouble(s) {
    if (!/^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|0[xX][0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?(?:[pP][+-]?\d+)?|inf|infinity|nan)$/i.test(s)) return NaN;
    var lower = s.toLowerCase().replace(/^\+/, "");
    if (lower === "inf" || lower === "infinity") return Infinity;
    if (lower === "-inf" || lower === "-infinity") return -Infinity;
    if (lower === "nan" || lower === "-nan") return NaN;
    if (/^-?0x/.test(lower)) return parseFloat(lower) === 0 && !/[1-9a-f]/.test(lower.slice(2)) ? 0 : Number(lower.replace(/^-/, "")) * (lower[0] === "-" ? -1 : 1);
    return Number(s);
  }

  function trim(s) { return s.replace(/^[\s\u0085]+|[\s\u0085]+$/g, ""); }
  function trimSpaces(s) { return s.replace(/^[ \t]+|[ \t]+$/g, ""); }
  function replaceAll(s, find, replacement) { return s.split(find).join(replacement); }
  function containsCI(s, needle) { return s.toLowerCase().indexOf(needle.toLowerCase()) >= 0; }

  // A pattern written for NSRegularExpression: a leading "(?m)" becomes the
  // "m" flag, everything else carries over.
  function rx(pattern, flags) {
    flags = flags || "";
    if (pattern.indexOf("(?m)") === 0) { pattern = pattern.slice(4); flags += "m"; }
    return new RegExp(pattern, flags + "u");
  }
  function matches(pattern, text) { return rx(pattern).test(text); }
  function replacing(text, pattern, replacement) { return text.replace(rx(pattern, "g"), replacement); }
  function allMatches(pattern, text) {
    var out = [], re = rx(pattern, "g"), m;
    while ((m = re.exec(text)) !== null) {
      if (m[0] === "") re.lastIndex++;
      if (m.length > 1 && m[1] !== undefined) out.push(m[1]);
    }
    return out;
  }
  function firstMatch(pattern, text) { var all = allMatches(pattern, text); return all.length ? all[0] : null; }

  // MARK: Languages

  var LANGUAGES = ["HTML", "Swift", "Rust", "JavaScript", "JSON", "Go", "React", "HLSL", "GLSL",
    "Python", "TypeScript", "C/C++", "Kotlin", "Metal", "CSS"];
  function normalizedLanguage(name) {
    var wanted = trim(String(name || "")).toLowerCase();
    for (var i = 0; i < LANGUAGES.length; i++) if (LANGUAGES[i].toLowerCase() === wanted) return LANGUAGES[i];
    return "Unknown";
  }
  // The web preview flavor for a language, or null when it has none in a
  // browser (Metal and Swift preview only in the app).
  function flavorFor(language) {
    switch (normalizedLanguage(language)) {
      case "HTML": return "html";
      case "CSS": return "css";
      case "JavaScript": return "javascript";
      case "TypeScript": return "typescript";
      case "React": return "react";
      case "GLSL": return "glsl";
      default: return null;
    }
  }
  var FLAVOR_LANGUAGE = { html: "HTML", css: "CSS", javascript: "JavaScript", typescript: "TypeScript", react: "React", glsl: "GLSL" };

  // SnippetLinker.canContribute.
  function canContribute(dep, entry) {
    dep = normalizedLanguage(dep); entry = normalizedLanguage(entry);
    switch (entry) {
      case "HTML": case "React": case "JavaScript": case "TypeScript":
        return ["CSS", "JavaScript", "TypeScript", "React", "HTML", "GLSL"].indexOf(dep) >= 0;
      case "CSS": return dep === "HTML" || dep === "CSS";
      case "GLSL": return dep === "GLSL";
      default: return false;
    }
  }

  // SnippetLinker.resolve: helpers depth-first in dependency order, entry
  // last. `snippets` are {title, language, code, deps: [index]}.
  function resolve(snippets, entryIndex) {
    var entry = snippets[entryIndex];
    var visited = {}; visited[entryIndex] = true;
    var ordered = [];
    function visit(node) {
      (node.deps || []).forEach(function (i) {
        if (visited[i] || !snippets[i]) return;
        visited[i] = true;
        if (!canContribute(snippets[i].language, entry.language)) return;
        visit(snippets[i]);
        ordered.push(snippets[i]);
      });
    }
    visit(entry);
    return ordered.concat([entry]).map(function (s) {
      return { language: normalizedLanguage(s.language), code: String(s.code || ""), title: String(s.title || "") };
    });
  }

  // MARK: Document

  var typescriptPresets = '[["typescript", { "allExtensions": true }]]';

  function document_(linked, entryFlavor, appearance, runtime, policy) {
    policy = policy || { allowsCDNModules: false };
    linked = preparingScriptProject(linked, entryFlavor);
    var entry = linked[linked.length - 1];
    if (!entry) return skeleton(appearance, "");
    var helpers = helperRoles(linked, entryFlavor);
    var css = helpers.css.map(function (h) { return h.code; }).join("\n\n");
    var html = helpers.markup.map(function (h) { return strippingLeadingModuleLines(h.code); }).join("\n");
    var helperScript = helpers.script.map(function (h) { return h.code; }).join("\n\n");
    var helpersNeedBabel = helpers.script.some(function (h) { return h.language !== "JavaScript"; });
    var bootstrap = linked.some(function (s) { return usesBootstrap(s.code); });

    switch (entryFlavor) {
      case "html":
        return htmlDocument(entry.code, appearance, html, css, helperScript, helpersNeedBabel, runtime, bootstrap);
      case "css":
        return cssDocument(helpers.css.map(function (h) { return h.code; }).concat([entry.code]).join("\n\n"),
          html, appearance, runtime, bootstrap);
      case "javascript": case "typescript": {
        var combined = helperScript === "" ? entry.code : helperScript + "\n\n" + entry.code;
        var useBabel = entryFlavor === "typescript" || helpersNeedBabel;
        return scriptDocument(combined, appearance, useBabel ? runtime.babel : null,
          useBabel ? typescriptPresets : null, html, css, runtime, bootstrap);
      }
      case "react":
        return reactDocument(entry.code, appearance, runtime, helperScript, html, css, bootstrap, policy);
      case "glsl": {
        var all = helpers.glsl.concat([entry]);
        var vertex = all.filter(function (s) { return isVertexShader(s.code); });
        var fragment = all.filter(function (s) { return !isVertexShader(s.code); });
        var codes = function (list) { return list.map(function (s) { return s.code; }).join("\n\n"); };
        if (vertex.length === 0 || fragment.length === 0) return glslDocument(codes(all), null, appearance);
        return glslDocument(codes(fragment), codes(vertex), appearance);
      }
    }
    return skeleton(appearance, "");
  }

  function helperRoles(linked, entryFlavor) {
    var css = [], markup = [], script = [], glsl = [];
    linked.slice(0, -1).forEach(function (helper) {
      switch (helper.language) {
        case "CSS": css.push(helper); break;
        case "GLSL": glsl.push(helper); break;
        case "JavaScript": case "TypeScript": case "React": script.push(helper); break;
        case "HTML":
          if (entryFlavor === "react" && isJSXUsage(helper.code)) script.push({ language: "React", code: helper.code, title: "" });
          else markup.push(helper);
          break;
      }
    });
    return { css: css, markup: markup, script: script, glsl: glsl };
  }

  var BOOTSTRAP_MARKERS = [
    "\\bdata-bs-[a-z]+",
    "\\bbtn btn-|\\bbtn-(?:outline-|group\\b|close\\b)",
    "\\bnavbar(?:-expand|-brand|-toggler|-nav)",
    "\\bcard-(?:body|header|footer|title|text)\\b",
    "\\bcontainer-fluid\\b|\\bcol-(?:sm|md|lg|xl|xxl)-\\d",
    "\\bform-(?:control|select|check|floating)\\b|\\binput-group\\b",
    "\\blist-group(?:-item)?\\b|\\bmodal-(?:dialog|content|body)\\b",
    "\\bcarousel-(?:inner|item)\\b|\\baccordion-(?:item|button)\\b",
    "\\bdropdown-(?:menu|toggle|item)\\b|\\bprogress-bar\\b",
    "\\bspinner-(?:border|grow)\\b|\\boffcanvas\\b|\\bpage-link\\b",
    "\\bd-(?:flex|none|block|inline-block|grid)\\b",
    "\\bjustify-content-(?:center|between|around|start|end)\\b",
    "\\balign-items-(?:center|start|end|baseline)\\b",
    "\\btext-bg-|\\balert alert-|\\bbadge bg-",
    "(?:href|src)=[\"'][^\"']*bootstrap[^\"']*\\.(?:css|js)"
  ];
  function usesBootstrap(code) { return BOOTSTRAP_MARKERS.some(function (p) { return matches(p, code); }); }

  function isWordChar(c) { return /[\p{L}\p{N}_$.]/u.test(c); }
  function isSpace(c) { return /\s/u.test(c); }

  // [start, end) of the first complete top-level JSX element, or null.
  function firstJSXElement(code) {
    var open = code.search(/<[A-Za-z]/);
    if (open < 0) return null;
    var cursor = open + 1;
    var nameStart = cursor;
    while (cursor < code.length && isWordChar(code[cursor])) cursor++;
    var tag = code.slice(nameStart, cursor);

    function skipDelimited(i) { // returns new index, or -1 when nothing to skip
      if (i >= code.length) return -1;
      var opener = code[i];
      if (opener === "\"" || opener === "'") {
        i++;
        while (i < code.length) {
          if (code[i] === "\\") { i = Math.min(i + 2, code.length); continue; }
          if (code[i] === opener) return i + 1;
          i++;
        }
        return i;
      }
      if (opener !== "{") return -1;
      var depth = 0;
      while (i < code.length) {
        if (code[i] === "\"" || code[i] === "'") { var j = skipDelimited(i); i = j < 0 ? i : j; continue; }
        if (code[i] === "{") depth++;
        if (code[i] === "}") {
          depth--;
          i++;
          if (depth === 0) return i;
          continue;
        }
        i++;
      }
      return i;
    }
    // [newIndex, selfClosed]
    function finishOpeningTag(i) {
      var last = " ";
      while (i < code.length) {
        if (code[i] === "\"" || code[i] === "'" || code[i] === "{") {
          var j = skipDelimited(i); if (j >= 0) i = j;
          last = "x";
          continue;
        }
        if (code[i] === ">") return [i + 1, last === "/"];
        if (!isSpace(code[i])) last = code[i];
        i++;
      }
      return [i, false];
    }

    var first = finishOpeningTag(cursor);
    cursor = first[0];
    if (first[1]) return [open, cursor];

    var depth = 1;
    while (cursor < code.length && depth > 0) {
      var next = code.indexOf("<", cursor);
      if (next < 0) break;
      var i = next + 1;
      var closing = i < code.length && code[i] === "/";
      if (closing) i++;
      var start = i;
      while (i < code.length && isWordChar(code[i])) i++;
      if (code.slice(start, i) !== tag) { cursor = next + 1; continue; }
      if (closing) {
        while (i < code.length && code[i] !== ">") i++;
        if (i < code.length) i++;
        depth--;
        cursor = i;
        if (depth === 0) return [open, cursor];
      } else {
        var finished = finishOpeningTag(i);
        if (!finished[1]) depth++;
        cursor = finished[0];
      }
    }
    return [open, code.length];
  }

  function isJSXUsage(code) {
    var body = trim(strippingLeadingModuleLines(code));
    return body.indexOf("<") === 0 && /<[A-Z]/.test(body);
  }

  // MARK: HTML

  function htmlDocument(code, appearance, prependedHTML, extraCSS, helperScript, needsBabel, runtime, bootstrap) {
    prependedHTML = prependedHTML || ""; extraCSS = extraCSS || ""; helperScript = helperScript || "";
    var bootstrapCSS = runtime ? bootstrapStyle(runtime, bootstrap) : "";
    var bootstrapJS = runtime ? bootstrapScript(runtime, bootstrap) : "";
    var hasExtras = prependedHTML !== "" || extraCSS !== "" || helperScript !== "" || bootstrapCSS !== "";
    if (containsCI(code, "<html")) {
      var doc = insertingCSP(code, false);
      if (!hasExtras) return doc;
      if (bootstrapCSS !== "") doc = insertingBefore(bootstrapCSS, "</head>", doc, true);
      if (bootstrapJS !== "") doc = insertingBefore(bootstrapJS, "</body>", doc, false);
      if (extraCSS !== "") doc = insertingBefore(styleTag(extraCSS), "</head>", doc, true);
      if (prependedHTML !== "") doc = insertingAfterTag(prependedHTML, "<body", doc);
      if (helperScript !== "") {
        var block = executionBlock(helperScript, needsBabel && runtime ? runtime.babel : null, needsBabel ? typescriptPresets : null);
        doc = insertingBefore(block, "</body>", doc, false);
      }
      return doc;
    }
    var body = "";
    if (prependedHTML !== "") body += prependedHTML + "\n";
    body += code;
    if (helperScript !== "") {
      body += "\n" + executionBlock(helperScript, needsBabel && runtime ? runtime.babel : null, needsBabel ? typescriptPresets : null);
    }
    if (bootstrapJS !== "") body += "\n" + bootstrapJS;
    return skeleton(appearance, body, "", bootstrapCSS + styleTag(extraCSS));
  }

  function insertingCSP(doc, allowsCDNModules) {
    var meta = cspMeta(allowsCDNModules);
    var lower = doc.toLowerCase();
    var tags = ["<head", "<html"];
    for (var t = 0; t < tags.length; t++) {
      var open = lower.indexOf(tags[t]);
      if (open < 0) continue;
      var close = doc.indexOf(">", open + tags[t].length);
      if (close < 0) continue;
      return doc.slice(0, close + 1) + "\n" + meta + doc.slice(close + 1);
    }
    return meta + "\n" + doc;
  }

  function insertingBefore(fragment, marker, doc, fallbackPrefix) {
    var at = doc.toLowerCase().indexOf(marker.toLowerCase());
    if (at < 0) return fallbackPrefix ? fragment + "\n" + doc : doc + "\n" + fragment;
    return doc.slice(0, at) + fragment + "\n" + doc.slice(at);
  }

  function insertingAfterTag(fragment, tagPrefix, doc) {
    var open = doc.toLowerCase().indexOf(tagPrefix.toLowerCase());
    var close = open < 0 ? -1 : doc.indexOf(">", open + tagPrefix.length);
    if (close < 0) return fragment + "\n" + doc;
    return doc.slice(0, close + 1) + "\n" + fragment + doc.slice(close + 1);
  }

  // MARK: CSS

  function cssDocument(code, markup, appearance, runtime, bootstrap) {
    markup = markup || "";
    if (markup === "" && containsMarkup(code)) return htmlDocument(code, appearance, "", "", "", false, runtime, bootstrap);
    var demoMarkup = synthesizedMarkup(code);
    if (demoMarkup === null) demoMarkup = '<div class="demo">\n  <h2>Heading</h2>\n  <p>Paragraph with a <a href="#">link</a> and <code>code</code>.</p>\n  <button>Button</button>\n  <div class="card box item">.card .box .item</div>\n</div>';
    var bootstrapJS = runtime ? bootstrapScript(runtime, bootstrap) : "";
    var body = (markup === "" ? demoMarkup : markup) + "\n" + styleTag(code) + "\n" + bootstrapJS;
    return skeleton(appearance, body, "", runtime ? bootstrapStyle(runtime, bootstrap) : "");
  }

  // CSS markup synthesis — mirrors WebPreviewHTMLBuilder.synthesizedMarkup.

  var CSS_KNOWN_TAGS = ["div", "span", "p", "a", "button", "h1", "h2", "h3", "h4", "h5", "h6",
    "ul", "ol", "li", "input", "label", "img", "nav", "header", "footer",
    "section", "article", "main", "aside", "form", "textarea", "select",
    "table", "tr", "td", "th", "strong", "em", "small", "code", "pre",
    "blockquote", "figure", "svg", "canvas", "hr"];
  var CSS_VOID_TAGS = ["input", "img", "hr"];

  function cssNode(tag, classes, parent) {
    return { tag: tag, classes: classes, parent: parent, children: [],
      key: (tag || "") + classes.map(function (c) { return "." + c; }).join("") };
  }

  function synthesizedMarkup(code) {
    var scrubbed = code.replace(/\/\*[\s\S]*?\*\//g, "");
    scrubbed = scrubbed.replace(/"[^"\n]*"|'[^'\n]*'/g, "");

    var preludes = [];
    var buffer = "";
    for (var i = 0; i < scrubbed.length; i++) {
      var ch = scrubbed[i];
      if (ch === "{") { preludes.push(buffer); buffer = ""; }
      else if (ch === "}" || ch === ";") buffer = "";
      else buffer += ch;
    }

    var root = cssNode(null, [], null);
    var sawClass = false;
    preludes.forEach(function (prelude) {
      var trimmed = prelude.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, "");
      if (trimmed.charAt(0) === "@") return;
      trimmed.split(",").forEach(function (selector) {
        var s = selector.replace(/:{1,2}[A-Za-z-]+(\([^)]*\))?/g, "");
        s = s.replace(/\[[^\]]*\]/g, "");
        s = s.replace(/([>+~])/g, " $1 ");
        var tokens = s.split(/[ \t\n\r\f]/).filter(function (t) { return t !== ""; });

        var last = null;
        var sibling = false;
        tokens.forEach(function (token) {
          if (token === ">") { sibling = false; return; }
          if (token === "+" || token === "~") { sibling = true; return; }
          var tagMatch = /^([A-Za-z][A-Za-z0-9-]*)/.exec(token);
          var tagName = tagMatch ? tagMatch[1].toLowerCase() : null;
          var tag = tagName !== null && CSS_KNOWN_TAGS.indexOf(tagName) >= 0 ? tagName : null;
          var classes = [];
          var re = /\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g, m;
          while ((m = re.exec(token)) !== null) classes.push(m[1]);
          if (tag === null && classes.length === 0) return;
          if (classes.length > 0) sawClass = true;

          var target = sibling && last ? (last.parent || root) : (last || root);
          if (target.tag !== null && CSS_VOID_TAGS.indexOf(target.tag) >= 0) target = target.parent || root;
          var probe = cssNode(tag, classes, target);
          var node = null;
          for (var k = 0; k < target.children.length; k++) {
            if (target.children[k].key === probe.key) { node = target.children[k]; break; }
          }
          if (node === null) { target.children.push(probe); node = probe; }
          last = node;
          sibling = false;
        });
      });
    });
    if (!sawClass) return null;

    // BEM: a top-level `.block__element` belongs inside `.block`.
    root.children.slice().forEach(function (node) {
      if (node.tag !== null || node.classes.length !== 1) return;
      var at = node.classes[0].indexOf("__");
      if (at < 0) return;
      var block = node.classes[0].slice(0, at);
      var host = null;
      for (var h = 0; h < root.children.length; h++) {
        var c = root.children[h];
        if (c !== node && c.classes.length > 0 && c.classes[0] === block) { host = c; break; }
      }
      if (host === null) return;
      root.children.splice(root.children.indexOf(node), 1);
      var dup = host.children.some(function (k) { return k.key === node.key; });
      if (!dup) { node.parent = host; host.children.push(node); }
    });

    var deeperKeys = {};
    function collect(node) {
      node.children.forEach(function (child) { deeperKeys[child.key] = true; collect(child); });
    }
    root.children.forEach(collect);
    var tops = root.children.filter(function (n) { return !(n.children.length === 0 && deeperKeys[n.key]); });

    var lines = [];
    tops.forEach(function (top) { renderCSSNode(top, 0, lines); });
    return lines.join("\n");
  }

  function renderCSSNode(node, depth, lines) {
    var indent = new Array(depth + 1).join("  ");
    var tag = node.tag || inferredTag(node.classes);
    var attrs = node.classes.length === 0 ? "" : ' class="' + node.classes.join(" ") + '"';
    if (tag === "a") attrs += ' href="#"';
    if (tag === "img") attrs += ' alt=""';
    if (CSS_VOID_TAGS.indexOf(tag) >= 0) { lines.push(indent + "<" + tag + attrs + ">"); return; }
    if (node.children.length === 0) {
      lines.push(indent + "<" + tag + attrs + ">" + leafText(tag, node.classes) + "</" + tag + ">");
      return;
    }
    lines.push(indent + "<" + tag + attrs + ">");
    node.children.forEach(function (child) { renderCSSNode(child, depth + 1, lines); });
    lines.push(indent + "</" + tag + ">");
  }

  function inferredTag(classes) {
    function any(re) { return classes.some(function (c) { return re.test(c); }); }
    if (any(/(^|[-_])(btn|button)($|[-_])/i)) return "button";
    if (any(/(^|[-_])link($|[-_])/i)) return "a";
    return "div";
  }

  function leafText(tag, classes) {
    var named = classes.length > 0 ? humanizedClass(classes[0]) : null;
    switch (tag) {
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "Heading";
      case "p": return "Paragraph text";
      case "button": return named !== null ? named : "Button";
      case "a": return named !== null ? named : "Link";
      case "li": return named !== null ? named : "Item";
      case "label": return named !== null ? named : "Label";
      case "span": case "strong": case "em": case "small": case "code": case "td": case "th": case "blockquote":
        return named !== null ? named : "Text";
      case "div":
        var textual = /(^|[-_])(title|heading|headline|text|label|subtitle|caption|desc|description|badge|tag|chip|name|price)($|[-_])/i;
        if (classes.some(function (c) { return textual.test(c); })) return named !== null ? named : "";
        return "";
      default: return "";
    }
  }

  function humanizedClass(name) {
    var joined = name.split(/[-_]/).filter(function (w) { return w !== ""; }).join(" ");
    if (joined === "") return name;
    return joined.charAt(0).toUpperCase() + joined.slice(1);
  }

  function containsMarkup(code) {
    var scrubbed = code.replace(/\/\*[\s\S]*?\*\//g, "");
    scrubbed = scrubbed.replace(/"[^"\n]*"|'[^'\n]*'/g, "");
    return /<[a-zA-Z]/.test(scrubbed);
  }

  // MARK: JavaScript / TypeScript

  function scriptDocument(code, appearance, babel, presets, prependedHTML, extraCSS, runtime, bootstrap) {
    var body = "";
    if (prependedHTML) body += prependedHTML + "\n";
    body += executionBlock(code, babel, presets);
    var bootstrapJS = runtime ? bootstrapScript(runtime, bootstrap) : "";
    if (bootstrapJS !== "") body += "\n" + bootstrapJS;
    return skeleton(appearance, body, "", (runtime ? bootstrapStyle(runtime, bootstrap) : "") + styleTag(extraCSS || ""));
  }

  function executionBlock(code, babel, presets) {
    var babelTag = babel !== null && babel !== undefined ? "<script>" + babel + "</script>" : "";
    return '<pre id="console" class="snippet-console"></pre>\n' + babelTag + "\n<script>\n"
      + consoleShim(false) + "\n" + scriptProgram(code, babel !== null && babel !== undefined, presets) + "\n</script>";
  }

  function scriptProgram(code, useBabel, presets) {
    var run;
    if (useBabel && presets) {
      run = "const __out = Babel.transform(__snippetSource, { presets: " + presets + ', filename: "snippet.ts" });\n(0, eval)(__out.code);';
    } else {
      run = "(0, eval)(__snippetSource);";
    }
    return "const __snippetSource = " + jsonLiteral(code) + ";\ntry {\n  " + run
      + '\n} catch (e) {\n  __snippetConsole.append("error", __snippetErrorText(e));\n}';
  }

  // MARK: React

  function reactDocument(code, appearance, runtime, helperScript, prependedHTML, extraCSS, bootstrap, policy) {
    var result = reactSource(code, helperScript || "", policy);
    var body = "";
    if (prependedHTML) body += prependedHTML + "\n";
    body += tailwindBlock(runtime.tailwind || "") + '\n<div id="root"></div>\n<pre id="console" class="snippet-console"></pre>\n'
      + "<script>" + runtime.react + "</script>\n"
      + "<script>" + runtime.reactDOM + "</script>\n"
      + "<script>" + runtime.babel + "</script>\n"
      + "<script>\n" + consoleShim(true) + "\n" + reactProgram(result.source, result.cdn) + "\n</script>\n"
      + bootstrapScript(runtime, bootstrap);
    return skeleton(appearance, body, "", bootstrapStyle(runtime, bootstrap) + styleTag(extraCSS || ""),
      result.cdn.allowed.length > 0);
  }

  function reactProgram(source, cdn) {
    var loader = cdn.allowed.length === 0 ? "" :
      "  window.__snippetModules = window.__snippetModules || {};\n"
      + "  for (const __spec of [" + cdn.allowed.map(jsonLiteral).join(", ") + "]) {\n"
      + "    if (!window.__snippetModules[__spec]) {\n"
      + '      window.__snippetModules[__spec] = await import("https://esm.sh/" + __spec);\n'
      + "    }\n"
      + "  }";
    var blocked = cdn.blocked.length === 0 ? "" :
      '  __snippetConsole.append("error", ' + jsonLiteral("Blocked npm import(s): " + cdn.blocked.join(", ")
        + ". Allow this snippet to load packages from esm.sh to run it.") + ");";
    return "const __snippetSource = " + jsonLiteral(source) + ";\n" + [
      "// Tailwind can only see a component's utility classes once React has",
      "// put them in the DOM, so the stylesheet for them lands a tick after",
      "// mount — by which time any component that measured its own container",
      "// (every canvas/WebGL one) has latched a pre-layout size. They all",
      "// re-measure on window resize, so replaying that as the stylesheet",
      "// appears and grows repairs the size without knowing anything about",
      "// them. Mounting is never *blocked* on Tailwind: waiting on a compile",
      "// that may be slow (or on rAF, which a background window throttles to",
      "// a crawl) leaves the preview empty for as long as it takes.",
      "// Scoped to <head>, where Tailwind injects, so React's own DOM writes",
      "// in <body> can't feed a resize back into a component that resizes.",
      "function __snippetSettleLayout() {",
      "  if (!document.querySelector('style[type=\"text/tailwindcss\"]')) return;",
      "  let frame = 0;",
      "  const nudge = () => {",
      "    cancelAnimationFrame(frame);",
      "    frame = requestAnimationFrame(() => window.dispatchEvent(new Event(\"resize\")));",
      "  };",
      "  const observer = new MutationObserver(nudge);",
      "  observer.observe(document.head, { childList: true, characterData: true, subtree: true });",
      "  setTimeout(() => {",
      "    observer.disconnect();",
      "    nudge();",
      "  }, 1500);",
      "}",
      "// Re-applies prop overrides onto the previewed component wherever it",
      "// appears inside a usage snippet's JSX (`<div …><CursorGrid … /></div>`).",
      "// Assigned to `window` because the snippet runs through indirect eval,",
      "// which only sees globals — and on the update path this whole program",
      "// is wrapped in an IIFE.",
      "window.__snippetOverride = (node, target, overrides) => {",
      "  if (!overrides || !target || !React.isValidElement(node)) return node;",
      "  if (node.type === target) return React.cloneElement(node, overrides);",
      "  const children = node.props && node.props.children;",
      "  if (children === undefined || children === null) return node;",
      "  return React.cloneElement(node, undefined, React.Children.map(",
      "    children, (child) => window.__snippetOverride(child, target, overrides)",
      "  ));",
      "};",
      "async function __snippetMount() {",
      blocked,
      loader,
      "  // Discards a mount whose awaits were overtaken by a newer source",
      "  // update (the update path declares `__generation` in its wrapping",
      "  // IIFE; the document path has none).",
      "  if (typeof __generation !== \"undefined\" && __generation !== window.__previewGeneration) { return; }",
      "  const out = Babel.transform(__snippetSource, {",
      "    presets: [[\"react\"], [\"typescript\", { \"isTSX\": true, \"allExtensions\": true }]],",
      "    filename: \"snippet.tsx\"",
      "  });",
      "  (0, eval)(out.code);",
      "  const component = window.__SnippetExport;",
      "  if (!component) { throw new Error(\"No component found — export a default component or define one named App.\"); }",
      "  window.__previewRoot = window.__previewRoot || ReactDOM.createRoot(document.getElementById(\"root\"));",
      "  window.__snippetRender = (overrides) => {",
      "    if (overrides !== undefined) window.__snippetPropOverrides = overrides;",
      "    window.__previewRoot.render(",
      "      React.createElement(component, window.__snippetPropOverrides || null)",
      "    );",
      "  };",
      "  window.__snippetRender();",
      "  __snippetSettleLayout();",
      "}",
      "__snippetMount().catch((e) => {",
      "  __snippetConsole.append(\"error\", __snippetErrorText(e));",
      "});"
    ].join("\n");
  }

  var reactFallbackNames = [
    "useState", "useEffect", "useRef", "useMemo", "useCallback", "useContext",
    "useReducer", "useLayoutEffect", "useId", "useTransition", "useDeferredValue",
    "useImperativeHandle", "useSyncExternalStore", "Fragment", "createElement",
    "createContext", "forwardRef", "memo", "startTransition", "Children",
    "cloneElement", "isValidElement"
  ];

  function reactPrelude(code) {
    var react = reactFallbackNames.map(function (n) { return { imported: n, local: n }; });
    var reactDOM = [];
    var aliases = [];
    var boundElsewhere = {};

    var re = rx("(?m)^[ \\t]*import\\s+(?!type\\b)([^;'\"]*?)\\s*from\\s*[\"']([^\"'\\n]+)[\"']", "g"), m;
    while ((m = re.exec(code)) !== null) {
      var clause = m[1], spec = m[2];
      var isReact = spec === "react" || spec.indexOf("react/") === 0;
      var isReactDOM = spec === "react-dom" || spec.indexOf("react-dom/") === 0;
      if (!isReact && !isReactDOM) {
        importedLocalNames(clause).forEach(function (n) { boundElsewhere[n] = true; });
        continue;
      }
      var global = isReact ? "React" : "ReactDOM";
      var head = clause;
      var open = clause.indexOf("{"), close = clause.indexOf("}");
      if (open >= 0 && close >= 0 && open < close) {
        head = clause.slice(0, open);
        clause.slice(open + 1, close).split(",").forEach(function (part) {
          var entry = trim(part);
          if (entry === "" || entry.indexOf("type ") === 0) return;
          var pieces = entry.split(" as ").map(trimSpaces);
          var binding = { imported: pieces[0], local: pieces.length === 2 ? pieces[1] : pieces[0] };
          (isReact ? react : reactDOM).push(binding);
        });
      }
      var name = replaceAll(head, "* as", "").replace(/^[, \t\n]+|[, \t\n]+$/g, "");
      if (name !== "" && name !== global) aliases.push({ local: name, global: global });
    }

    var declared = {};
    function keep(local) {
      if (boundElsewhere[local] || declaresBinding(local, code)) return false;
      if (declared[local]) return false;
      declared[local] = true;
      return true;
    }
    function destructure(bindings, global) {
      var entries = bindings.filter(function (b) { return keep(b.local); })
        .map(function (b) { return b.imported === b.local ? b.local : b.imported + ": " + b.local; });
      return entries.length === 0 ? null : "const { " + entries.join(", ") + " } = " + global + ";";
    }
    var lines = aliases.filter(function (a) { return keep(a.local); })
      .map(function (a) { return "const " + a.local + " = " + a.global + ";"; });
    var r = destructure(react, "React"); if (r) lines.push(r);
    var rd = destructure(reactDOM, "ReactDOM"); if (rd) lines.push(rd);
    return lines.length === 0 ? "" : lines.join("\n") + "\n\n";
  }

  function importedLocalNames(clause) {
    return replaceAll(clause, "* as", ",").split(/[{},]/)
      .map(trim)
      .filter(function (s) { return s !== "" && s.indexOf("type ") !== 0; })
      .map(function (s) { var parts = s.split(" as "); return trimSpaces(parts[parts.length - 1]); });
  }

  // Unicode-mode patterns refuse escapes of anything but syntax characters.
  function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&"); }

  function declaresBinding(name, code) {
    var e = escapeRegExp(name);
    return [
      "\\b(?:const|let|var|function|class)\\s+" + e + "\\b",
      "\\b(?:const|let|var)\\s*\\{[^}]*\\b" + e + "\\b[^}]*\\}\\s*="
    ].some(function (p) { return matches(p, code); });
  }

  function reactSource(code, helperScript, policy) {
    var fullCode = helperScript + "\n" + code;
    var detected = unsupportedImports(fullCode);
    var cdn = policy && policy.allowsCDNModules ? { allowed: detected, blocked: [] } : { allowed: [], blocked: detected };
    var bindings = cdn.allowed.length === 0 ? "" : cdnImportBindings(fullCode);
    var source = stripModuleSyntax(code, true);
    var mount = reactMountTarget(code);
    var target = mount !== null ? "(typeof " + mount + " !== \"undefined\" ? " + mount + " : null)" : "null";
    var usageComponent = "";
    if (helperScript !== "") {
      var strippedHelper = stripModuleSyntax(helperScript, false);
      var trimmed = trim(strippedHelper);
      if (trimmed.indexOf("<") === 0) {
        var first = firstJSXElement(trimmed);
        if (first) trimmed = trimmed.slice(first[0], first[1]);
        while (trimmed.slice(-1) === ";") trimmed = trim(trimmed.slice(0, -1));
        usageComponent = "\n\nconst __SnippetUsage = (__props) => window.__snippetOverride((<>\n" + trimmed
          + "\n</>), " + target + ", __props);";
      } else {
        source = strippedHelper + "\n\n" + source;
      }
    }
    source = bindings + reactPrelude(fullCode) + source;
    source += usageComponent + "\n\nwindow.__SnippetExport = (typeof __SnippetUsage !== \"undefined\" && __SnippetUsage) || (typeof __SnippetDefault !== \"undefined\" && __SnippetDefault) || " + target + ";";
    return { source: source, cdn: cdn };
  }

  function cdnImportBindings(code) {
    var re = rx("(?m)^[ \\t]*import\\b([\\s\\S]*?)\\bfrom[ \\t]*[\"']([^\"'\\n]*)[\"']", "g"), m;
    var lines = [], declared = {};
    function insert(n) { if (declared[n]) return false; declared[n] = true; return true; }
    while ((m = re.exec(code)) !== null) {
      var spec = m[2];
      if (spec.indexOf(".") === 0 || spec.indexOf("/") === 0 || spec === "react" || spec === "react-dom"
          || spec.indexOf("react/") === 0 || spec.indexOf("react-dom/") === 0) continue;
      var clause = trim(m[1]);
      var module = "window.__snippetModules[" + jsonLiteral(spec) + "]";
      var namespaceName = firstMatch("\\*\\s*as\\s+([A-Za-z_$][\\w$]*)", clause);
      if (namespaceName !== null && insert(namespaceName)) lines.push("const " + namespaceName + " = " + module + ";");
      var namedBody = firstMatch("\\{([\\s\\S]*?)\\}", clause);
      if (namedBody !== null) {
        var entries = [];
        namedBody.split(",").forEach(function (part) {
          var name = trim(part);
          if (name === "") return;
          var pieces = name.split(" as ");
          if (pieces.length === 2) {
            var local = trimSpaces(pieces[1]);
            if (!insert(local)) return;
            entries.push(trimSpaces(pieces[0]) + ": " + local);
            return;
          }
          if (!insert(name)) return;
          entries.push(name);
        });
        if (entries.length) lines.push("const { " + entries.join(", ") + " } = " + module + ";");
      }
      var defaultName = firstMatch("^([A-Za-z_$][\\w$]*)", clause);
      if (defaultName !== null && defaultName !== "type" && insert(defaultName)) {
        lines.push("const " + defaultName + " = (" + module + ".default !== undefined ? " + module + ".default : " + module + ");");
      }
    }
    return lines.length === 0 ? "" : lines.join("\n") + "\n\n";
  }

  function strippingLeadingModuleLines(html) {
    return html.replace(/^(?:\s*import\b[\s\S]*?["'][^"'\n]*["'][ \t]*;?)+[ \t]*\n?/u, "");
  }

  function stripModuleSyntax(code, rewriteDefaultExport) {
    var source = replacing(code, "(?m)^[ \\t]*import\\b[\\s\\S]*?[\"'][^\"'\\n]*[\"'][ \\t]*;?", "");
    source = replacing(source, "(?m)^[ \\t]*export[ \\t]*\\{[\\s\\S]*?\\}([ \\t]*from[ \\t]*[\"'][^\"'\\n]*[\"'])?[ \\t]*;?", "");
    if (rewriteDefaultExport) {
      var named = firstMatch("export\\s+default\\s+(?:async\\s+)?function\\s+([A-Za-z_$][\\w$]*)", source);
      if (named === null) named = firstMatch("export\\s+default\\s+class\\s+([A-Za-z_$][\\w$]*)", source);
      if (named !== null) {
        source = replacing(source, "export\\s+default\\s+(?=(?:async\\s+)?function\\b|class\\b)", "");
        source += "\n\nconst __SnippetDefault = " + named + ";";
      } else {
        source = replaceAll(source, "export default", "const __SnippetDefault =");
      }
    } else {
      source = replaceAll(source, "export default function", "function");
      source = replaceAll(source, "export default class", "class");
      source = replaceAll(source, "export default", "void");
    }
    return replacing(source, "(?m)^\\s*export\\s+", "");
  }

  function unsupportedImports(code) {
    var seen = {};
    return allMatches("(?m)^[ \\t]*import\\b[\\s\\S]*?[\"']([^\"'\\n]*)[\"']", code).filter(function (spec) {
      if (spec.indexOf(".") === 0 || spec.indexOf("/") === 0 || spec === "react" || spec === "react-dom"
          || spec.indexOf("react/") === 0 || spec.indexOf("react-dom/") === 0) return false;
      if (seen[spec]) return false;
      seen[spec] = true;
      return true;
    });
  }

  function reactMountTarget(code) {
    var name = firstMatch("export\\s+default\\s+function\\s+([A-Z]\\w*)", code);
    if (name !== null) return name;
    if (matches("export\\s+default\\b", code)) return firstMatch("export\\s+default\\s+([A-Z]\\w*)", code);
    if (matches("(?:function|const|let|var|class)\\s+App\\b", code)) return "App";
    var all = allMatches("(?:function|const|let|var|class)\\s+([A-Z]\\w*)", code);
    return all.length ? all[all.length - 1] : null;
  }

  // MARK: Multi-file WebGL2

  function uncomment(code) {
    return code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  }
  function isVertexShader(code) { return matches("\\bgl_Position\\b", uncomment(code)); }

  var shaderImportPattern = "(?m)^[ \\t]*import[ \\t]+([A-Za-z_$][\\w$]*)[ \\t]+from[ \\t]*[\"']([^\"'\\n]*\\.(?:glsl|vert|frag|vs|fs|vsh|fsh|comp)(?:\\?[^\"'\\n]*)?)[\"'][ \\t]*;?";
  function rewritingShaderImports(code) {
    return code.replace(rx(shaderImportPattern, "g"), function (_, name, path) {
      return "const " + name + " = __snippetShader(\"" + path + "\");";
    });
  }

  function hasModuleSyntax(code) {
    return matches("(?m)^[ \\t]*(?:import(?:[ \\t]+[\\w${*\"']|[ \\t]*[{*\"'])|export\\b)", code);
  }

  function preparingScriptProject(linked, entryFlavor) {
    if (["javascript", "typescript", "react", "html"].indexOf(entryFlavor) < 0 || linked.length === 0) return linked;
    var shaders = linked.slice(0, -1).filter(function (s) { return s.language === "GLSL"; });
    var importsShaders = false;
    var prepared = linked.map(function (source) {
      if (["JavaScript", "TypeScript", "React"].indexOf(source.language) < 0) return source;
      var code = rewritingShaderImports(source.code);
      if (code !== source.code) importsShaders = true;
      if (entryFlavor !== "react" && hasModuleSyntax(code)) code = stripModuleSyntax(code, false);
      return { language: source.language, code: code, title: source.title };
    });
    if (shaders.length === 0 && !importsShaders) return prepared;

    var runtime = shaderRuntime(shaders);
    var result = prepared.slice(0, -1);
    var entry = prepared[prepared.length - 1];
    switch (entryFlavor) {
      case "html": {
        var tag = "<script>\n" + runtime + "\n</script>";
        var code = containsCI(entry.code, "<head") ? insertingAfterTag(tag, "<head", entry.code) : tag + "\n" + entry.code;
        result.push({ language: "HTML", code: code, title: entry.title });
        break;
      }
      case "react":
        result.push({ language: entry.language, code: runtime + "\n" + entry.code, title: entry.title });
        break;
      default:
        result.unshift({ language: "JavaScript", code: runtime, title: "" });
        result.push(entry);
    }
    return result;
  }

  function shaderRuntime(shaders) {
    var entries = shaders.map(function (shader) {
      return "{title:" + jsonLiteral(shader.title) + ",type:" + jsonLiteral(isVertexShader(shader.code) ? "vertex" : "fragment")
        + ",source:" + jsonLiteral(shader.code) + "}";
    }).join(",");
    return [
      "(function () {",
      "  var list = [" + entries + "];",
      "  function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, \"-\").replace(/^-+|-+$/g, \"\"); }",
      "  function keys(name) {",
      "    var base = String(name).split(/[?#]/)[0].split(\"/\").pop();",
      "    var stem = base.replace(/\\.[^.]+$/, \"\");",
      "    return [base.toLowerCase(), slug(base), stem.toLowerCase(), slug(stem)];",
      "  }",
      "  var byKey = Object.create(null), named = {}, ids = [];",
      "  list.forEach(function (s) {",
      "    keys(s.title).forEach(function (k) { if (k && !(k in byKey)) byKey[k] = s; });",
      "    named[s.title] = s.source;",
      "    ids.push([slug(s.title), s]);",
      "  });",
      "  [[\"vertex\", [\"vertex-shader\", \"vs\", \"vshader\", \"vert\"]], [\"fragment\", [\"fragment-shader\", \"fs\", \"fshader\", \"frag\"]]].forEach(function (pair) {",
      "    var ofType = list.filter(function (s) { return s.type === pair[0]; });",
      "    if (ofType.length !== 1) return;",
      "    named[pair[0]] = ofType[0].source;",
      "    [pair[0]].concat(pair[1]).forEach(function (k) {",
      "      if (!(k in byKey)) byKey[k] = ofType[0];",
      "      ids.push([k, ofType[0]]);",
      "    });",
      "  });",
      "  function lookup(name) {",
      "    var ks = keys(name);",
      "    for (var i = 0; i < ks.length; i++) if (ks[i] && byKey[ks[i]]) return byKey[ks[i]].source;",
      "    return null;",
      "  }",
      "  window.__snippetShaders = named;",
      "  window.__snippetLookupShader = lookup;",
      "  window.__snippetShader = function (name) {",
      "    var source = lookup(name);",
      "    if (source === null) {",
      "      throw new Error('No connected GLSL snippet matches \"' + name + '\". '",
      "        + (list.length ? \"Connected shaders: \" + list.map(function (s) { return s.title; }).join(\", \") : \"Connect the shader as a GLSL snippet.\"));",
      "    }",
      "    return source;",
      "  };",
      "  document.querySelectorAll(\"script[data-snippet-shader]\").forEach(function (el) { el.remove(); });",
      "  ids.forEach(function (pair) {",
      "    if (!pair[0] || document.getElementById(pair[0])) return;",
      "    var el = document.createElement(\"script\");",
      "    el.type = pair[1].type === \"vertex\" ? \"x-shader/x-vertex\" : \"x-shader/x-fragment\";",
      "    el.id = pair[0];",
      "    el.setAttribute(\"data-snippet-shader\", \"\");",
      "    el.textContent = pair[1].source;",
      "    (document.head || document.documentElement).appendChild(el);",
      "  });",
      "  if (!window.__snippetFetchWrapped && window.fetch) {",
      "    window.__snippetFetchWrapped = true;",
      "    var originalFetch = window.fetch;",
      "    window.fetch = function (input) {",
      "      var url = typeof input === \"string\" ? input : (input && input.url) || String(input);",
      "      var source = window.__snippetLookupShader(url);",
      "      if (source !== null) return Promise.resolve(new Response(source, { headers: { \"Content-Type\": \"text/plain\" } }));",
      "      return originalFetch.apply(this, arguments);",
      "    };",
      "  }",
      "})();"
    ].join("\n");
  }

  // MARK: GLSL

  function needsMainImageEntry(code) {
    var u = uncomment(code);
    return matches("\\bvoid\\s+mainImage\\s*\\(", u) && !matches("\\bvoid\\s+main\\s*\\(", u);
  }

  function glslDocument(code, vertex, appearance) {
    var fragment;
    if (code.indexOf("#version") >= 0) {
      fragment = code;
    } else {
      var entry = needsMainImageEntry(code) ? "\n/*snippet-glsl-main*/\nvoid main() { mainImage(fragColor, gl_FragCoord.xy); }" : "";
      fragment = "#version 300 es\n/*snippet-glsl-header*/\nprecision highp float;\nuniform float iTime;\nuniform vec2 iResolution;\nuniform vec4 iMouse;\nout vec4 fragColor;\n" + code + entry;
    }
    var vertexSource;
    if (vertex !== null) {
      var firstLine = fragment.replace(/^\n+/, "").split("\n")[0];
      var fragmentVersion = trimSpaces(firstLine);
      var needsVersion = vertex.indexOf("#version") < 0 && fragmentVersion.indexOf("#version") === 0;
      vertexSource = jsonLiteral(needsVersion ? fragmentVersion + "\n" + vertex : vertex);
    } else {
      vertexSource = jsonLiteral("#version 300 es\nin vec2 p;\nvoid main() { gl_Position = vec4(p, 0.0, 1.0); }");
    }
    var body = [
      "<canvas id=\"glcanvas\"></canvas>",
      "<pre id=\"console\" class=\"snippet-console\"></pre>",
      "<script>",
      consoleShim(true),
      "// Custom uniforms drive the preview's parameter controls: overrides",
      "// arrive via the same __snippetRender(overrides) hook the React",
      "// flavor uses, and are applied every frame.",
      "const __customUniforms = " + glslUniformsJSON(fragment) + ";",
      "window.__snippetRender = (overrides) => {",
      "  if (overrides !== undefined) window.__snippetPropOverrides = overrides;",
      "};",
      "function __snippetHexToRGB(hex) {",
      "  let d = hex.startsWith(\"#\") ? hex.slice(1) : hex;",
      "  if (d.length === 3) d = d.split(\"\").map((c) => c + c).join(\"\");",
      "  const v = parseInt(d, 16);",
      "  return isNaN(v) ? [0, 0, 0] : [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];",
      "}",
      "function __applyCustomUniforms(gl) {",
      "  const overrides = window.__snippetPropOverrides || {};",
      "  for (const u of __customUniforms) {",
      "    if (!u.loc) continue;",
      "    const v = overrides[u.name] !== undefined ? overrides[u.name] : u.def;",
      "    if (u.type === \"float\") gl.uniform1f(u.loc, Number(v));",
      "    else if (u.type === \"int\") gl.uniform1i(u.loc, Math.round(Number(v)));",
      "    else if (u.type === \"bool\") gl.uniform1i(u.loc, v ? 1 : 0);",
      "    else if (u.type === \"color\") {",
      "      const c = __snippetHexToRGB(String(v));",
      "      if (u.size === 4) gl.uniform4f(u.loc, c[0], c[1], c[2], 1.0);",
      "      else gl.uniform3f(u.loc, c[0], c[1], c[2]);",
      "    }",
      "  }",
      "}",
      "const __fragmentSource = " + jsonLiteral(fragment) + ";",
      "const __vertexSource = " + vertexSource + ";",
      "const canvas = document.getElementById(\"glcanvas\");",
      "const gl = canvas.getContext(\"webgl2\");",
      "if (!gl) {",
      "  __snippetConsole.append(\"error\", \"WebGL2 unavailable\");",
      "} else {",
      "  function compile(type, src) {",
      "    const s = gl.createShader(type);",
      "    gl.shaderSource(s, src);",
      "    gl.compileShader(s);",
      "    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {",
      "      throw new Error(gl.getShaderInfoLog(s));",
      "    }",
      "    return s;",
      "  }",
      "  try {",
      "    const program = gl.createProgram();",
      "    gl.attachShader(program, compile(gl.VERTEX_SHADER, __vertexSource));",
      "    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, __fragmentSource));",
      "    gl.linkProgram(program);",
      "    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {",
      "      throw new Error(gl.getProgramInfoLog(program));",
      "    }",
      "    gl.useProgram(program);",
      "    const buf = gl.createBuffer();",
      "    gl.bindBuffer(gl.ARRAY_BUFFER, buf);",
      "    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);",
      "    // The default vertex stage reads \"p\"; a connected one names its",
      "    // own position input, so feed the triangle to its first attribute.",
      "    let loc = gl.getAttribLocation(program, \"p\");",
      "    if (loc < 0 && gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES) > 0) {",
      "      loc = gl.getAttribLocation(program, gl.getActiveAttrib(program, 0).name);",
      "    }",
      "    if (loc >= 0) {",
      "      gl.enableVertexAttribArray(loc);",
      "      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);",
      "    }",
      "    const uTime = gl.getUniformLocation(program, \"iTime\");",
      "    const uResolution = gl.getUniformLocation(program, \"iResolution\");",
      "    const uMouse = gl.getUniformLocation(program, \"iMouse\");",
      "    for (const u of __customUniforms) u.loc = gl.getUniformLocation(program, u.name);",
      "    let mouse = [0, 0, 0, 0];",
      "    canvas.addEventListener(\"pointermove\", (e) => {",
      "      const r = canvas.getBoundingClientRect();",
      "      mouse[0] = (e.clientX - r.left) * devicePixelRatio;",
      "      mouse[1] = (r.height - (e.clientY - r.top)) * devicePixelRatio;",
      "    });",
      "    canvas.addEventListener(\"pointerdown\", () => { mouse[2] = 1; });",
      "    canvas.addEventListener(\"pointerup\", () => { mouse[2] = 0; });",
      "    const start = performance.now();",
      "    function frame() {",
      "      const w = canvas.clientWidth * devicePixelRatio;",
      "      const h = canvas.clientHeight * devicePixelRatio;",
      "      if (canvas.width !== w || canvas.height !== h) {",
      "        canvas.width = w; canvas.height = h;",
      "      }",
      "      gl.viewport(0, 0, w, h);",
      "      if (uTime) gl.uniform1f(uTime, (performance.now() - start) / 1000);",
      "      if (uResolution) gl.uniform2f(uResolution, w, h);",
      "      if (uMouse) gl.uniform4f(uMouse, mouse[0], mouse[1], mouse[2], mouse[3]);",
      "      __applyCustomUniforms(gl);",
      "      gl.drawArrays(gl.TRIANGLES, 0, 3);",
      "      requestAnimationFrame(frame);",
      "    }",
      "    frame();",
      "  } catch (e) {",
      "    __snippetConsole.append(\"error\", String(e && e.message || e));",
      "  }",
      "}",
      "</script>"
    ].join("\n");
    return skeleton(appearance, body, "#glcanvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }");
  }

  // PreviewParamDetector.glslParams, as the in-page uniform list.
  function glslUniformsJSON(fragment) {
    var re = rx("(?m)^[ \\t]*uniform\\s+(float|int|bool|vec3|vec4)\\s+(\\w+)\\s*;[ \\t]*(?://[ \\t]*=[ \\t]*(\\S+))?", "g"), m;
    var excluded = { iTime: true, iResolution: true, iMouse: true }, seen = {}, entries = [];
    while ((m = re.exec(fragment)) !== null) {
      var type = m[1], name = m[2], annotated = m[3] === undefined ? "" : m[3];
      if (excluded[name] || seen[name]) continue;
      seen[name] = true;
      var n = jsonLiteral(name);
      if (type === "float") {
        var d = parseSwiftDouble(annotated);
        entries.push('{"name": ' + n + ', "type": "float", "def": ' + swiftDouble(isNaN(d) ? 0 : d) + "}");
      } else if (type === "int") {
        var i = /^[+-]?\d+$/.test(annotated) && Math.abs(parseInt(annotated, 10)) <= 9223372036854775807 ? parseInt(annotated, 10) : 0;
        entries.push('{"name": ' + n + ', "type": "int", "def": ' + i + "}");
      } else if (type === "bool") {
        entries.push('{"name": ' + n + ', "type": "bool", "def": ' + (annotated === "true") + "}");
      } else {
        var hex = annotated.indexOf("#") === 0 ? annotated : "#000000";
        var isVec4 = matches("uniform\\s+vec4\\s+" + name + "\\b", fragment);
        entries.push('{"name": ' + n + ', "type": "color", "size": ' + (isVec4 ? 4 : 3) + ', "def": ' + jsonLiteral(hex) + "}");
      }
    }
    return "[" + entries.join(", ") + "]";
  }

  // MARK: Shared pieces

  function cspMeta(allowsCDNModules) {
    var scriptSrc = "'unsafe-inline' 'unsafe-eval'" + (allowsCDNModules ? " https://esm.sh" : "");
    return "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src " + scriptSrc
      + "; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'\">";
  }

  function skeleton(appearance, body, extraCSS, headExtras, allowsCDNModules) {
    return [
      "<!doctype html>",
      "<html>",
      "<head>",
      "<meta charset=\"utf-8\">",
      cspMeta(!!allowsCDNModules),
      "<meta name=\"color-scheme\" content=\"" + (appearance.isDark ? "dark" : "light") + "\">",
      "<style>",
      ":root { --preview-bg: " + appearance.backgroundHex + "; --preview-text: " + appearance.textHex + "; }",
      "html, body { margin: 0; padding: 0; height: 100%; }",
      "body {",
      "  background: var(--preview-bg);",
      "  color: var(--preview-text);",
      "  font: 14px -apple-system, system-ui, sans-serif;",
      "  padding: 16px;",
      "  box-sizing: border-box;",
      "  display: flex;",
      "  flex-direction: column;",
      "}",
      "/* The React mount point fills the preview and centers what it mounts,",
      "   mirroring the demo frame every ReactBits component is authored",
      "   against: `h-full`/`w-full` roots need a parent with a real height,",
      "   and a small component reads as placed rather than dropped in the",
      "   top-left corner. */",
      "#root {",
      "  flex: 1 1 auto;",
      "  min-height: 0;",
      "  display: flex;",
      "  align-items: center;",
      "  justify-content: center;",
      "  overflow: hidden;",
      "}",
      "/* Usage snippets frame their demo at a fixed size (`height: 600px`),",
      "   which on the site sits in a page that scrolls. Here the pane is the",
      "   frame, so a taller demo would just be cut off — clipping a glass",
      "   orb's top and bottom. Capping makes it shrink to fit instead; it",
      "   never stretches anything smaller. */",
      "#root > * { max-width: 100%; max-height: 100%; }",
      ".snippet-console {",
      "  font: 12px ui-monospace, monospace;",
      "  white-space: pre-wrap;",
      "  margin: 0;",
      "  flex: 0 1 auto;",
      "  overflow: auto;",
      "}",
      "/* An untouched console must not reserve space, and a chatty one (a",
      "   component logging from `onChange` on every scroll tick) must not",
      "   push the preview off screen. */",
      ".snippet-console:empty { display: none; }",
      "#root ~ .snippet-console { max-height: 33%; }",
      ".snippet-console .error { color: #ff6b6b; }",
      extraCSS || "",
      "</style>" + (headExtras || ""),
      "</head>",
      "<body>",
      body,
      "</body>",
      "</html>"
    ].join("\n");
  }

  function tailwindBlock(tailwind) {
    if (tailwind === "") return "";
    return "<style type=\"text/tailwindcss\">\n@import \"tailwindcss/theme\" layer(theme);\n@import \"tailwindcss/utilities\" layer(utilities);\n@layer base { *, ::before, ::after { box-sizing: border-box; } }\n</style>\n<script>" + tailwind + "</script>";
  }

  function bootstrapStyle(runtime, needed) {
    if (!needed || !runtime.bootstrapCSS) return "";
    return styleTag(runtime.bootstrapCSS.replace(/^@charset\s+"[^"]*";/, ""));
  }
  function bootstrapScript(runtime, needed) {
    if (!needed || !runtime.bootstrapJS) return "";
    return "<script>" + runtime.bootstrapJS + "</script>";
  }
  function styleTag(css) {
    if (css === "") return "";
    return "<style>" + replaceAll(css, "</style", "<\\/style") + "</style>";
  }

  function consoleShim(errorsOnly) {
    return [
      "const __snippetConsole = {",
      "  el: document.getElementById(\"console\"),",
      "  // A component that logs on every animation/scroll tick would otherwise",
      "  // grow the panel without bound; only the newest lines are worth keeping.",
      "  limit: 200,",
      "  errorsOnly: " + errorsOnly + ",",
      "  append(level, text) {",
      "    if (!this.el) return;",
      "    if (this.errorsOnly && level !== \"error\") return;",
      "    const line = document.createElement(\"div\");",
      "    if (level === \"error\") line.className = \"error\";",
      "    line.textContent = text;",
      "    this.el.appendChild(line);",
      "    while (this.el.childElementCount > this.limit) {",
      "      this.el.removeChild(this.el.firstElementChild);",
      "    }",
      "    this.el.scrollTop = this.el.scrollHeight;",
      "  }",
      "};",
      "for (const level of [\"log\", \"info\", \"warn\", \"error\"]) {",
      "  const original = console[level].bind(console);",
      "  console[level] = (...args) => {",
      "    original(...args);",
      "    __snippetConsole.append(level, args.map(a => {",
      "      try { return typeof a === \"string\" ? a : JSON.stringify(a); }",
      "      catch { return String(a); }",
      "    }).join(\" \"));",
      "  };",
      "}",
      "window.addEventListener(\"error\", (e) => {",
      "  // Errors inside cross-origin (CDN module) callbacks are muted by the",
      "  // browser to a bare \"Script error.\" with no location — pure noise.",
      "  if (e.message === \"Script error.\" && !e.filename) return;",
      "  __snippetConsole.append(\"error\", e.message);",
      "});",
      "// WebKit's Error.stack omits the \"Name: message\" head line, so a bare",
      "// `e.stack` renders as an anonymous stack — always prepend the head.",
      "function __snippetErrorText(e) {",
      "  if (!e) return String(e);",
      "  const head = e.name ? e.name + \": \" + e.message : String(e);",
      "  return e.stack ? head + \"\\n\" + e.stack : head;",
      "}"
    ].join("\n");
  }

  // The runtime files each document needs: the page fetches only these.
  var RUNTIME_KEYS = ["react", "reactDOM", "babel", "tailwind", "bootstrapCSS", "bootstrapJS"];

  root.SnippetPreview = {
    flavorFor: flavorFor,
    canContribute: canContribute,
    resolve: resolve,
    document: function (linked, entryFlavor, appearance, runtime, policy) {
      var normalized = linked.map(function (s) {
        return { language: normalizedLanguage(s.language), code: String(s.code), title: String(s.title || "") };
      });
      return document_(normalized, entryFlavor, appearance, runtime, policy);
    },
    runtimeKeys: RUNTIME_KEYS,
    usesBootstrap: usesBootstrap
  };
})(typeof window !== "undefined" ? window : this);
