import { useState } from "react";
import { tr } from "../i18n";
import { notify } from "./Dialog";

type Item = { name: string; quantity: string; price: string };

// Integer quantities, prices in yuan. Bounds keep even 100 maximum subtotals
// within Number.MAX_SAFE_INTEGER. Treat unrelated tables as ordinary CSV.
function subtotal({ quantity, price }: Item) {
  if (!/^\d{1,5}$/.test(quantity) || !/^\d{1,6}(\.\d{1,2})?$/.test(price)) return null;
  const [yuan, fraction = ""] = price.split(".");
  return Number(quantity) * (Number(yuan) * 100 + Number(fraction.padEnd(2, "0")));
}

export function costItems(rows: string[][]): Item[] | null {
  if (rows.length < 2 || rows.length > 101) return null;
  const columns = rows[0].map(x => x.trim().toLowerCase());
  if (!["项目,数量,单价", "item,quantity,unit_price"].includes(columns.join(",")) || columns.length !== 3) return null; // i18n-ignore: CSV column identifiers
  const items: Item[] = [];
  for (const row of rows.slice(1)) {
    if (row.length !== 3) return null;
    const [name, quantity, price] = row.map(x => x.trim());
    const item = { name, quantity, price };
    if (!name || subtotal(item) === null) return null;
    items.push(item);
  }
  return items;
}

const money = (cents: number) => "¥" + (cents / 100).toLocaleString("en-US", {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});

export default function CostSheet({ original }: { original: Item[] }) {
  const [items, setItems] = useState(original);
  const prior = original.reduce((n, item) => n + subtotal(item)!, 0);
  const values = items.map(subtotal);
  const valid = !values.includes(null);
  const total = values.reduce<number>((n, value) => n + (value ?? 0), 0);
  const delta = total - prior;

  async function copy() {
    const lines = items.map((row, i) => row.name + "  " + row.quantity + " × " + row.price + " = " + money(values[i]!));
    lines.push(tr("试算合计") + " " + money(total));
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      notify(tr("已复制"), "info");
    } catch { notify(tr("无法复制，请选择文字后手动复制。")); }
  }

  return <div className="cost-sheet">
    <div className="cost-total">
      <span>{tr("试算合计")}</span>
      <strong>{valid ? money(total) : "—"}</strong>
      <span>{valid && delta !== 0 ? tr("比原表{change}", { change: (delta > 0 ? " +" : " −") + money(Math.abs(delta)) }) : tr("仅在本机试算，不修改原表")}</span>
    </div>
    <div className="cost-line muted small">
      <span>{tr("项目")}</span><span>{tr("数量")}</span><span>{tr("单价")}</span><span>{tr("小计")}</span>
    </div>
    {items.map((item, index) => <div key={index} className="cost-line">
      <span>{item.name}</span>
      {(["quantity", "price"] as const).map(field => <input key={field}
        aria-label={item.name + " " + (field === "quantity" ? tr("数量") : tr("单价"))}
        aria-invalid={subtotal({ ...original[index], [field]: item[field] }) === null}
        inputMode={field === "quantity" ? "numeric" : "decimal"} maxLength={field === "quantity" ? 5 : 9}
        value={item[field]} onChange={e => {
          const value = e.currentTarget.value;
          setItems(list => list.map((row, i) => i === index ? { ...row, [field]: value } : row));
        }} />)}
      <span>{values[index] == null ? "—" : money(values[index])}</span>
    </div>)}
    {!valid && <p className="error-text small" role="alert">{tr("数量为最多五位非负整数，单价最多六位整数、两位小数。")}</p>}
    <div className="row">
      <button className="btn small" onClick={() => setItems(original)}>{tr("恢复原值")}</button>
      <button className="btn small" disabled={!valid} onClick={copy}>{tr("复制试算结果")}</button>
    </div>
  </div>;
}
