import type { ReactNode } from "react";

// A text section as a person reads it: paragraphs, line breaks, simple lists and **bold**, and nothing
// else. Everything is rendered as text by React, so markup or a link in a model's answer shows as written.

type Block = { kind: "p" | "ul" | "ol"; lines: string[] };

const BULLET = /^\s*[-*•]\s+/;
const NUMBER = /^\s*\d+[.)]\s+/;

const kindOf = (line: string): Block["kind"] => (BULLET.test(line) ? "ul" : NUMBER.test(line) ? "ol" : "p");

// A blank line ends a block; so does a list starting or ending, so "Blocking:\n- a\n- b" is a line
// of text and then a list.
function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  // Set by a blank line, so the next line starts a block of its own.
  let broken = true;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (!line.trim()) {
      broken = true;
      continue;
    }
    const kind = kindOf(line);
    const last = blocks.at(-1);
    if (!broken && last?.kind === kind) last.lines.push(line);
    else blocks.push({ kind, lines: [line] });
    broken = false;
  }
  return blocks;
}

const BOLD = /\*\*(.+?)\*\*/g;

// "**Blocked** work" with its starred words in bold; split keeps each captured word at an odd index.
const inline = (text: string): ReactNode[] => text.split(BOLD).map((part, index) => (index % 2 ? <strong key={index}>{part}</strong> : part));

export function PlainText({ text }: { text: string }) {
  return (
    <div className="result-text">
      {blocksOf(text).map((block, index) => {
        if (block.kind === "p") return <p key={index}>{inline(block.lines.join("\n"))}</p>;
        const items = block.lines.map((line, at) => <li key={at}>{inline(line.replace(block.kind === "ul" ? BULLET : NUMBER, ""))}</li>);
        // A numbered list keeps the model's first number, so a list split by a paragraph reads on.
        return block.kind === "ul" ? <ul key={index}>{items}</ul> : <ol key={index} start={parseInt(block.lines[0], 10)}>{items}</ol>;
      })}
    </div>
  );
}
