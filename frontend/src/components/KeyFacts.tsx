import "./SettingsDetails.css";

/** Text that has to stay on screen, as short labelled lines instead of a paragraph. */
export function KeyFacts({ items }: { items: (readonly [label: string, text: string] | false | null | undefined)[] }) {
  return (
    <dl className="key-facts">
      {items.map(item => item && <div key={item[0]}><dt>{item[0]}</dt><dd>{item[1]}</dd></div>)}
    </dl>
  );
}
