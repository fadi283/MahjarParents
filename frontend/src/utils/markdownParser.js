const UNSAFE_HREF_CHARS_RE = /[\s\x00-\x1f\x7f<>"']/;
const ALLOWED_PROTOCOLS = new Set(['https:', 'http:', 'mailto:', 'tel:']);

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const HR_RE = /^(?:---+|\*\*\*+|___+)\s*$/;
const BLOCKQUOTE_RE = /^>{1,6}\s?(.*)$/;
const UL_ITEM_RE = /^[-*+]\s+(.+)$/;
const OL_ITEM_RE = /^\d+[.)]\s+(.+)$/;
const FENCE_RE = /^```/;
const TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/;

/**
 * Strictly validate a Markdown link href, allowing only safe protocols.
 */
export function sanitizeMarkdownHref(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = rawUrl.trim();
  if (!cleaned || UNSAFE_HREF_CHARS_RE.test(cleaned)) {
    return '';
  }

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return '';
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    return '';
  }
  return cleaned;
}

function splitTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isBlockStart(lines, index) {
  const raw = lines[index];
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (FENCE_RE.test(trimmed)) return true;
  if (HEADING_RE.test(trimmed)) return true;
  if (HR_RE.test(trimmed)) return true;
  if (BLOCKQUOTE_RE.test(trimmed)) return true;
  if (UL_ITEM_RE.test(trimmed)) return true;
  if (OL_ITEM_RE.test(trimmed)) return true;
  if (
    trimmed.includes('|') &&
    index + 1 < lines.length &&
    TABLE_SEP_RE.test(lines[index + 1].trim())
  ) {
    return true;
  }
  return false;
}

/**
 * Parse Markdown text into structured AST blocks (linear time, zero HTML injection).
 */
export function parseMarkdownBlocks(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return [];
  }

  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (FENCE_RE.test(trimmed)) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !FENCE_RE.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && FENCE_RE.test(lines[i].trim())) {
        i += 1;
      }
      blocks.push({ type: 'code', content: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(HEADING_RE);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // Simple GFM pipe table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1].trim())
    ) {
      const headers = splitTableCells(trimmed);
      const rows = [];
      i += 2;
      while (i < lines.length) {
        const rowTrimmed = lines[i].trim();
        if (!rowTrimmed || !rowTrimmed.includes('|')) break;
        rows.push(splitTableCells(rowTrimmed));
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length) {
        const match = lines[i].trim().match(BLOCKQUOTE_RE);
        if (!match) break;
        quoteLines.push(match[1]);
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (UL_ITEM_RE.test(trimmed)) {
      const items = [];
      while (i < lines.length) {
        const match = lines[i].trim().match(UL_ITEM_RE);
        if (!match) break;
        items.push(match[1].trim());
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (OL_ITEM_RE.test(trimmed)) {
      const items = [];
      while (i < lines.length) {
        const match = lines[i].trim().match(OL_ITEM_RE);
        if (!match) break;
        items.push(match[1].trim());
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph (preserve internal line breaks until blank line or next block)
    const paraLines = [lines[i].trim()];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }

  return blocks;
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\[[^\]\n]+\]\([^\s)\n]+\))|(\*\*\*[^*\n]+?\*\*\*)|(\*\*[^*\n]+?\*\*)|(__[^_\n]+?__)|(~~[^~\n]+?~~)|(\*[^*\n]+?\*)|((?:^|(?<=\s))_[^_\n]+?_(?=$|[\s.,،؛:!؟)\]]))/g;

/**
 * Tokenize a single line of inline Markdown into safe renderable segments.
 */
export function tokenizeInlineMarkdown(text) {
  if (typeof text !== 'string' || !text) return [];
  const tokens = [];
  let lastIndex = 0;
  INLINE_TOKEN_RE.lastIndex = 0;

  let match;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }

    const full = match[0];
    if (match[1]) {
      tokens.push({ type: 'code', value: full.slice(1, -1) });
    } else if (match[2]) {
      const sepIdx = full.indexOf('](');
      const label = full.slice(1, sepIdx);
      const rawHref = full.slice(sepIdx + 2, -1);
      const safeHref = sanitizeMarkdownHref(rawHref);
      if (safeHref) {
        tokens.push({ type: 'link', label, href: safeHref });
      } else {
        tokens.push({ type: 'text', value: label });
      }
    } else if (match[3]) {
      tokens.push({ type: 'boldItalic', value: full.slice(3, -3) });
    } else if (match[4] || match[5]) {
      tokens.push({ type: 'bold', value: full.slice(2, -2) });
    } else if (match[6]) {
      tokens.push({ type: 'strike', value: full.slice(2, -2) });
    } else if (match[7] || match[8]) {
      tokens.push({ type: 'italic', value: full.slice(1, -1) });
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) });
  }

  return tokens;
}
