/**
 * lib/fetch/html-to-markdown.js — dependency-free HTML → Markdown.
 *
 * The Files-panel capture pipeline needs readable Markdown for the vault, and
 * the repo has no HTML→Markdown dependency. The only prior art,
 * lib/hermes/extractContent.js `stripHtml()`, throws structure away, which is
 * fine for a model attachment but useless for a note we want to keep.
 *
 * This is intentionally small: parse tags into a tree, drop page chrome
 * (scripts/styles/nav), then render the tags that carry meaning. Unknown tags
 * render their children, so an unhandled wrapper never swallows content.
 */

/** Elements whose subtree carries no readable content. */
const DROP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'form',
  'button',
  'select',
  'textarea',
  'nav',
  'head',
]);

/** Void elements never have children, so they must not be pushed on the stack. */
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Tags whose contents should be treated as block-level (spaced) output. */
const INLINE_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'cite',
  'code',
  'del',
  'em',
  'i',
  'img',
  'ins',
  'kbd',
  'mark',
  'q',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'u',
]);

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  bull: '•',
  middot: '·',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
};

/**
 * Decode the named + numeric entities we actually meet in articles.
 * @param {string} input
 * @returns {string}
 */
export function decodeEntities(input) {
  return String(input).replace(
    /&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi,
    (match, body) => {
      if (body[0] === '#') {
        const hex = body[1] === 'x' || body[1] === 'X';
        const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        return match;
      }
      const named = ENTITIES[body.toLowerCase()];
      return named === undefined ? match : named;
    },
  );
}

/**
 * Parse an attribute string into a plain object. Values are entity-decoded.
 * @param {string} raw
 * @returns {Record<string, string>}
 */
function parseAttrs(raw) {
  const attrs = {};
  const re =
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
  let match;
  while ((match = re.exec(raw))) {
    const name = match[1].toLowerCase();
    let value = match[2] ?? '';
    if (value.startsWith('"') || value.startsWith("'")) {
      value = value.slice(1, -1);
    }
    attrs[name] = decodeEntities(value);
  }
  return attrs;
}

/**
 * Build a lightweight DOM from an HTML string. No dependency, no validation,
 * just enough structure to render text faithfully.
 * @param {string} html
 * @returns {{tag: string, children: Array}}
 */
export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const token =
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;

  let last = 0;
  let match;
  while ((match = token.exec(html))) {
    const text = html.slice(last, match.index);
    if (text) stack[stack.length - 1].children.push({ tag: '#text', text });
    last = token.lastIndex;

    // Comments / doctype / CDATA carry no content.
    if (!match[1] && !match[2]) continue;

    if (match[1]) {
      const name = match[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const name = match[2].toLowerCase();
    const node = {
      tag: name,
      attrs: parseAttrs(match[3] || ''),
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    if (!VOID_TAGS.has(name) && !match[4]) stack.push(node);
  }

  const tail = html.slice(last);
  if (tail) stack[stack.length - 1].children.push({ tag: '#text', text: tail });
  return root;
}

/** Resolve an href/src against the document URL, keeping the raw value on failure. */
function resolveUrl(value, baseUrl) {
  if (!value) return '';
  if (!baseUrl) return value;
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return value;
  }
}

function rawText(node) {
  if (node.tag === '#text') return node.text;
  return (node.children || []).map(rawText).join('');
}

/**
 * Render a node to Markdown.
 * @param {object} node
 * @param {{baseUrl: string, listDepth: number, pre: boolean}} ctx
 * @returns {string}
 */
function renderNode(node, ctx) {
  if (node.tag === '#text') {
    if (ctx.pre) return decodeEntities(node.text);
    return decodeEntities(node.text).replace(/\s+/g, ' ');
  }

  const tag = node.tag;
  if (DROP_TAGS.has(tag)) return '';

  const children = node.children || [];
  const inline = () => children.map((child) => renderNode(child, ctx)).join('');
  const block = () => children.map((child) => renderNode(child, ctx)).join('');
  const heading = (level) =>
    `\n\n${'#'.repeat(level)} ${inline().replace(/\s+/g, ' ').trim()}\n\n`;

  switch (tag) {
    case '#root':
    case 'html':
    case 'body':
    case 'div':
    case 'section':
    case 'article':
    case 'main':
    case 'header':
    case 'footer':
    case 'aside':
    case 'figure':
    case 'figcaption':
    case 'details':
    case 'summary':
    case 'dl':
    case 'dt':
    case 'dd':
    case 'address':
    case 'time':
    case 'label':
    case 'tbody':
    case 'thead':
    case 'tfoot':
      return block();

    case 'h1':
      return heading(1);
    case 'h2':
      return heading(2);
    case 'h3':
      return heading(3);
    case 'h4':
      return heading(4);
    case 'h5':
      return heading(5);
    case 'h6':
      return heading(6);

    case 'p':
      return `\n\n${inline().trim()}\n\n`;

    case 'br':
      return '  \n';
    case 'hr':
      return '\n\n---\n\n';

    case 'strong':
    case 'b': {
      const inner = inline().trim();
      return inner ? `**${inner}**` : '';
    }
    case 'em':
    case 'i': {
      const inner = inline().trim();
      return inner ? `*${inner}*` : '';
    }
    case 'del':
    case 's':
    case 'strike': {
      const inner = inline().trim();
      return inner ? `~~${inner}~~` : '';
    }
    case 'mark': {
      const inner = inline().trim();
      return inner ? `==${inner}==` : '';
    }
    case 'code': {
      const inner = decodeEntities(rawText(node)).replace(/`/g, '\\`').trim();
      return inner ? `\`${inner}\`` : '';
    }
    case 'pre': {
      const code = children.find((child) => child.tag === 'code');
      const source = code || node;
      const lang =
        (code?.attrs?.class || '').match(/(?:language|lang)-([\w+-]+)/)?.[1] ||
        '';
      const text = decodeEntities(rawText(source)).replace(/\n+$/, '');
      return `\n\n\`\`\`${lang}\n${text}\n\`\`\`\n\n`;
    }

    case 'a': {
      const href = resolveUrl(node.attrs?.href || '', ctx.baseUrl);
      const label = inline().replace(/\s+/g, ' ').trim();
      if (!href || href.startsWith('javascript:')) return label;
      if (!label) return href;
      return `[${label}](${encodeURI(href)})`;
    }
    case 'img': {
      const src = resolveUrl(node.attrs?.src || '', ctx.baseUrl);
      if (!src || src.startsWith('data:')) return '';
      const alt = (node.attrs?.alt || '').replace(/\s+/g, ' ').trim();
      return `![${alt}](${encodeURI(src)})`;
    }

    case 'blockquote': {
      const inner = block().trim();
      if (!inner) return '';
      const quoted = inner
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${quoted}\n\n`;
    }

    case 'ul':
    case 'ol': {
      const items = children.filter((child) => child.tag === 'li');
      if (items.length === 0) return block();
      const start = Number.parseInt(node.attrs?.start || '1', 10) || 1;
      const lines = items.map((li, index) => {
        const marker = tag === 'ol' ? `${start + index}. ` : '- ';
        const inner =
          (li.children || [])
            .map((child) => renderNode(child, ctx))
            .join('')
            .trim() || '';
        const indented = inner.replace(/\n{2,}/g, '\n').replace(/\n/g, '\n  ');
        return `${marker}${indented}`;
      });
      return `\n\n${lines.join('\n')}\n\n`;
    }
    case 'li':
      return block();

    case 'table':
      return renderTable(node, ctx);

    default:
      return INLINE_TAGS.has(tag) ? inline() : block();
  }
}

/** Render a <table> as a GitHub-flavoured Markdown table. */
function renderTable(node, ctx) {
  const rows = [];
  const collect = (n) => {
    for (const child of n.children || []) {
      if (child.tag === 'tr') rows.push(child);
      else if (
        child.tag === 'table' ||
        child.tag === 'thead' ||
        child.tag === 'tbody' ||
        child.tag === 'tfoot'
      ) {
        collect(child);
      }
    }
  };
  collect(node);
  if (rows.length === 0) return '';

  const grid = rows.map((row) =>
    (row.children || [])
      .filter((cell) => cell.tag === 'td' || cell.tag === 'th')
      .map((cell) =>
        (cell.children || [])
          .map((child) => renderNode(child, ctx))
          .join('')
          .replace(/\s+/g, ' ')
          .replace(/\|/g, '\\|')
          .trim(),
      ),
  );

  const width = Math.max(...grid.map((row) => row.length));
  const pad = (row) => {
    const cells = [...row];
    while (cells.length < width) cells.push('');
    return `| ${cells.join(' | ')} |`;
  };

  const header = grid[0];
  const divider = `| ${Array.from({ length: width }, () => '---').join(' | ')} |`;
  const body = grid.slice(1).map(pad);
  return `\n\n${pad(header)}\n${divider}${body.length ? `\n${body.join('\n')}` : ''}\n\n`;
}

/**
 * Collapse runs of blank lines. Whitespace *inside* a line is normalised when
 * each text node renders, so this deliberately does not squash runs of spaces:
 * doing that here would flatten list indentation and the two trailing spaces
 * that encode a Markdown hard break (`<br>`).
 */
function tidy(markdown) {
  return markdown
    .replace(/\u00a0/g, ' ')
    .replace(/^[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Convert an HTML document (or fragment) to Markdown.
 * @param {string} html
 * @param {{baseUrl?: string}} [options]
 * @returns {string}
 */
export function htmlToMarkdown(html, { baseUrl = '' } = {}) {
  if (!html) return '';
  const tree = parseHtml(String(html));
  const body = findFirst(tree, 'body') || findFirst(tree, 'article') || tree;
  const markdown = renderNode(body, { baseUrl, listDepth: 0, pre: false });
  return tidy(markdown);
}

/** Depth-first search for the first element with the given tag. */
function findFirst(node, tag) {
  for (const child of node.children || []) {
    if (child.tag === tag) return child;
    const nested = findFirst(child, tag);
    if (nested) return nested;
  }
  return null;
}

/**
 * Best-effort page title: <title>, then <meta property="og:title">, then <h1>.
 * @param {string} html
 * @returns {string}
 */
export function extractHtmlTitle(html) {
  if (!html) return '';
  const title = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (title && title.trim())
    return decodeEntities(title).replace(/\s+/g, ' ').trim();

  const og = String(html).match(
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
  )?.[1];
  if (og && og.trim()) return decodeEntities(og).trim();

  const h1 = String(html).match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  if (h1 && h1.trim()) {
    return decodeEntities(h1.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}
