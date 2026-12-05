/**
 * A minimal YAML subset parser for the K1 model files.
 *
 * Supports what `agents/model/*.yaml` uses: block mappings, block sequences,
 * double-quoted scalars with `\\` and `\"` escapes, plain scalars, integers and
 * booleans, and full-line `#` comments. Flow collections, anchors, multi-line
 * scalars and tags are rejected with a named error rather than guessed.
 *
 * @post A parse error names the 1-based line and the construct that failed.
 */

/** A parse failure that names its line. */
export class YamlError extends Error {
  constructor(line, message) {
    super(`yaml: line ${line}: ${message}`);
    this.name = "YamlError";
  }
}

/**
 * Parse the subset.
 * @pre `text` uses spaces for indentation (tabs are rejected).
 * @post Returns plain objects, arrays, strings, numbers and booleans only.
 */
export function parseYaml(text) {
  const lines = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    if (raw.includes("\t")) throw new YamlError(index + 1, "tab indentation");
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, content: trimmed, line: index + 1 });
  });
  if (lines.length === 0) return {};
  const [value, next] = parseBlock(lines, 0, lines[0].indent);
  if (next !== lines.length) throw new YamlError(lines[next].line, "unexpected content");
  return value;
}

function parseBlock(lines, index, indent) {
  const first = lines[index];
  if (first.content.startsWith("- ")) return parseSequence(lines, index, indent);
  return parseMapping(lines, index, indent);
}

function parseSequence(lines, index, indent) {
  const out = [];
  while (index < lines.length) {
    const item = lines[index];
    if (item.indent < indent) break;
    if (item.indent > indent) throw new YamlError(item.line, "over-indented sequence item");
    if (!item.content.startsWith("- ") && item.content !== "-") break;
    const rest = item.content === "-" ? "" : item.content.slice(2).trim();
    index += 1;
    if (rest === "") {
      const [value, next] = parseBlock(lines, index, lines[index]?.indent ?? indent + 2);
      out.push(value);
      index = next;
      continue;
    }
    const pair = splitPair(rest);
    if (pair === undefined) {
      out.push(scalar(rest, item.line));
      continue;
    }
    const object = {};
    const childIndent = lines[index]?.indent ?? indent + 2;
    if (childIndent <= indent) throw new YamlError(item.line, "empty mapping item");
    if (pair.value === "") {
      const [value, next] = parseBlock(lines, index, childIndent);
      object[pair.key] = value;
      index = next;
    } else {
      object[pair.key] = scalar(pair.value, item.line);
      index = parseMappingInto(lines, index, childIndent, object);
    }
    out.push(object);
  }
  return [out, index];
}

function parseMapping(lines, index, indent) {
  const object = {};
  return [object, parseMappingInto(lines, index, indent, object)];
}

function parseMappingInto(lines, index, indent, object) {
  while (index < lines.length) {
    const entry = lines[index];
    if (entry.indent < indent) break;
    if (entry.indent > indent) throw new YamlError(entry.line, "over-indented mapping key");
    if (entry.content.startsWith("- ")) break;
    const pair = splitPair(entry.content);
    if (pair === undefined) throw new YamlError(entry.line, "expected `key: value`");
    index += 1;
    if (pair.value === "") {
      if (index >= lines.length || lines[index].indent <= indent) {
        object[pair.key] = null;
        continue;
      }
      const [value, next] = parseBlock(lines, index, lines[index].indent);
      object[pair.key] = value;
      index = next;
    } else {
      object[pair.key] = scalar(pair.value, entry.line);
    }
  }
  return index;
}

function splitPair(content) {
  const match = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(content);
  if (!match) return undefined;
  return { key: match[1], value: (match[2] ?? "").trim() };
}

function scalar(raw, line) {
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"') || raw.length < 2) throw new YamlError(line, "unterminated string");
    const body = raw.slice(1, -1);
    let out = "";
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i];
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const next = body[i + 1];
      if (next === "\\") out += "\\";
      else if (next === '"') out += '"';
      else if (next === "n") out += "\n";
      else throw new YamlError(line, `unsupported escape \\${next}`);
      i += 1;
    }
    return out;
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (raw.startsWith("[") || raw.startsWith("{") || raw.startsWith("&") || raw.startsWith("*") || raw.startsWith("|") || raw.startsWith(">")) {
    throw new YamlError(line, "unsupported YAML construct (flow/anchor/block scalar)");
  }
  return raw;
}
