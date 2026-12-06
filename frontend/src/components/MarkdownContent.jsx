import React from 'react';
import {
  parseMarkdownBlocks,
  tokenizeInlineMarkdown,
} from '../utils/markdownParser.js';

function renderInline(text, keyPrefix) {
  const tokens = tokenizeInlineMarkdown(text);
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-in-${idx}`;
    switch (token.type) {
      case 'code':
        return (
          <code key={key} dir="auto">
            {token.value}
          </code>
        );
      case 'link':
        return (
          <a
            key={key}
            href={token.href}
            target="_blank"
            rel="noopener noreferrer"
            className="markdown-content__link"
          >
            {token.label}
          </a>
        );
      case 'boldItalic':
        return (
          <strong key={key}>
            <em>{token.value}</em>
          </strong>
        );
      case 'bold':
        return <strong key={key}>{token.value}</strong>;
      case 'italic':
        return <em key={key}>{token.value}</em>;
      case 'strike':
        return <del key={key}>{token.value}</del>;
      default:
        return <React.Fragment key={key}>{token.value}</React.Fragment>;
    }
  });
}

function renderLinesWithBreaks(lines, keyPrefix) {
  return lines.map((line, idx) => (
    <React.Fragment key={`${keyPrefix}-ln-${idx}`}>
      {idx > 0 && <br />}
      {renderInline(line, `${keyPrefix}-ln-${idx}`)}
    </React.Fragment>
  ));
}

export default function MarkdownContent({ content = '', className = '' }) {
  const blocks = parseMarkdownBlocks(content);
  if (blocks.length === 0) return null;

  const containerClass = ['markdown-content', className].filter(Boolean).join(' ');

  return (
    <div className={containerClass} dir="rtl">
      {blocks.map((block, idx) => {
        const key = `md-${idx}`;
        switch (block.type) {
          case 'heading': {
            const level = Math.min(Math.max(block.level, 1), 4);
            const Tag = level === 1 ? 'h4' : level === 2 ? 'h5' : 'h6';
            return (
              <Tag
                key={key}
                className={`markdown-content__heading markdown-content__heading--${level}`}
              >
                {renderInline(block.text, key)}
              </Tag>
            );
          }
          case 'hr':
            return <hr key={key} className="markdown-content__hr" />;
          case 'code':
            return (
              <pre key={key} className="markdown-content__pre" dir="ltr">
                <code>{block.content}</code>
              </pre>
            );
          case 'blockquote':
            return (
              <blockquote key={key}>
                {renderLinesWithBreaks(block.lines, key)}
              </blockquote>
            );
          case 'ul':
            return (
              <ul key={key}>
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-li-${itemIdx}`}>
                    {renderInline(item, `${key}-li-${itemIdx}`)}
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key}>
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-li-${itemIdx}`}>
                    {renderInline(item, `${key}-li-${itemIdx}`)}
                  </li>
                ))}
              </ol>
            );
          case 'table':
            return (
              <div key={key} className="markdown-content__table-wrap">
                <table>
                  <thead>
                    <tr>
                      {block.headers.map((header, hIdx) => (
                        <th key={`${key}-th-${hIdx}`}>
                          {renderInline(header, `${key}-th-${hIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  {block.rows.length > 0 && (
                    <tbody>
                      {block.rows.map((row, rIdx) => (
                        <tr key={`${key}-tr-${rIdx}`}>
                          {block.headers.map((_, cIdx) => (
                            <td key={`${key}-td-${rIdx}-${cIdx}`}>
                              {renderInline(row[cIdx] ?? '', `${key}-td-${rIdx}-${cIdx}`)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  )}
                </table>
              </div>
            );
          default:
            return (
              <p key={key} className="markdown-content__paragraph">
                {renderLinesWithBreaks(block.lines, key)}
              </p>
            );
        }
      })}
    </div>
  );
}
