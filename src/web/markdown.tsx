import type { ComponentChildren } from "preact";

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()"']+)/g;

/** 누를 수 있는 주소. 없으면 모두 누를 수 있다. */
type Links = ReadonlySet<string> | undefined;

/** 답에 쓰는 만큼만 푸는 마크다운. HTML 문자열을 만들지 않으므로 끼워 넣기 공격이 통하지 않는다. */
function format(text: string, links: Links): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    out.push(text.slice(last, m.index));
    const [whole, code, bold, label, href, bare] = m;
    if (code) out.push(<code>{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong>{bold.slice(2, -2)}</strong>);
    else if (links && !links.has((href ?? bare)!)) out.push(href ? `${label} (${href})` : bare);
    else out.push(<a href={href ?? bare} target="_blank" rel="noreferrer">{label ?? bare}</a>);
    last = m.index + whole.length;
  }
  out.push(text.slice(last));
  return out;
}

const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

export function Markdown({ text, links }: { text: string; links?: Links }) {
  const inline = (part: string) => format(part, links);
  const lines = text.split("\n");
  const blocks: ComponentChildren[] = [];
  let i = 0;
  const take = (test: (line: string) => boolean) => {
    const start = i;
    while (i < lines.length && test(lines[i]!)) i++;
    return lines.slice(start, i);
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) i++;
    else if (line.startsWith("```")) {
      i++;
      blocks.push(<pre>{take((l) => !l.startsWith("```")).join("\n")}</pre>);
      i++;
    } else if (/^#{1,6} /.test(line)) {
      blocks.push(<h3>{inline(line.replace(/^#+ /, ""))}</h3>);
      i++;
    } else if (/^\s*[-*] /.test(line)) {
      blocks.push(<ul>{take((l) => /^\s*[-*] /.test(l)).map((l) => <li>{inline(l.replace(/^\s*[-*] /, ""))}</li>)}</ul>);
    } else if (/^\s*\d+[.)] /.test(line)) {
      const start = Number.parseInt(line, 10);
      blocks.push(
        <ol start={start}>{take((l) => /^\s*\d+[.)] /.test(l)).map((l) => <li>{inline(l.replace(/^\s*\d+[.)] /, ""))}</li>)}</ol>,
      );
    } else if (line.trim().startsWith("|") && /^[\s|:-]+$/.test(lines[i + 1] ?? "")) {
      const [head, , ...rows] = take((l) => l.trim().startsWith("|"));
      blocks.push(
        <div class="table">
          <table>
            <thead><tr>{cells(head!).map((c) => <th>{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.map((r) => <tr>{cells(r).map((c) => <td>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else {
      const first = i++;
      take((l) => !!l.trim() && !/^(```|#{1,6} |\s*[-*] |\s*\d+[.)] )/.test(l) && !l.trim().startsWith("|"));
      blocks.push(<p>{inline(lines.slice(first, i).join("\n"))}</p>);
    }
  }
  return <div class="prose">{blocks}</div>;
}
