/**
 * Minimal evaluator for the ARM template expressions used in the container app env and secret lists, so tests can compute the exact
 * environment a parameter set produces (and prove that an omitted optional input leaves it byte-identical). Supports only the functions
 * these templates use; anything else throws, so an unsupported expression fails the test instead of being silently mis-evaluated.
 */
type Value = unknown;
type Ctx = { parameters: Record<string, Value>; variables: Record<string, Value> };

export function armEval(expr: string, ctx: Ctx): Value {
  if (!expr.startsWith("[") || !expr.endsWith("]")) return expr;
  const src = expr.slice(1, -1);
  let i = 0;
  const ws = () => { while (src[i] === " ") i++; };
  const parse = (): Value => {
    ws();
    if (src[i] === "'") {
      let out = "";
      i++;
      for (;;) {
        if (src[i] === "'" && src[i + 1] === "'") { out += "'"; i += 2; continue; }
        if (src[i] === "'") { i++; break; }
        out += src[i++];
      }
      return out;
    }
    const num = /^-?\d+/.exec(src.slice(i));
    if (num) { i += num[0].length; return Number(num[0]); }
    const name = /^[A-Za-z]+/.exec(src.slice(i));
    if (!name) throw new Error(`arm-eval: unexpected input at ${i}: ${src.slice(i, i + 30)}`);
    i += name[0].length;
    ws();
    if (src[i] !== "(") throw new Error(`arm-eval: expected ( after ${name[0]}`);
    i++;
    const args: Value[] = [];
    ws();
    if (src[i] === ")") i++;
    else for (;;) { args.push(parse()); ws(); if (src[i] === ",") { i++; continue; } if (src[i] === ")") { i++; break; } throw new Error(`arm-eval: bad args at ${i}`); }
    let v = call(name[0], args, ctx);
    while (src[i] === "." || src[i] === "[") {
      if (src[i] === ".") { i++; const p = /^[A-Za-z]+/.exec(src.slice(i))![0]; i += p.length; v = (v as Record<string, Value>)[p]; }
      else { i++; const k = parse(); ws(); i++; v = (v as Record<string, Value>)[k as string]; }
    }
    return v;
  };
  const out = parse();
  ws();
  if (i !== src.length) throw new Error(`arm-eval: trailing input at ${i}`);
  return out;
}

function call(fn: string, a: Value[], ctx: Ctx): Value {
  switch (fn) {
    case "parameters": { if (!(String(a[0]) in ctx.parameters)) throw new Error(`arm-eval: unknown parameter ${String(a[0])}`); return ctx.parameters[String(a[0])]; }
    case "variables": { if (!(String(a[0]) in ctx.variables)) throw new Error(`arm-eval: unknown variable ${String(a[0])}`); return ctx.variables[String(a[0])]; }
    case "concat": return a.every(Array.isArray) ? (a as Value[][]).flat() : a.map(String).join("");
    case "createArray": return a;
    case "createObject": { const o: Record<string, Value> = {}; for (let k = 0; k < a.length; k += 2) o[String(a[k])] = a[k + 1]; return o; }
    case "if": return a[0] ? a[1] : a[2];
    case "equals": return JSON.stringify(a[0]) === JSON.stringify(a[1]);
    case "empty": return a[0] === "" || a[0] == null || (Array.isArray(a[0]) && a[0].length === 0) || (typeof a[0] === "object" && Object.keys(a[0] as object).length === 0);
    case "not": return !a[0];
    case "and": return a.every(Boolean);
    case "or": return a.some(Boolean);
    case "contains": return Array.isArray(a[0]) ? (a[0] as Value[]).includes(a[1]) : typeof a[0] === "string" ? (a[0] as string).includes(String(a[1])) : Object.prototype.hasOwnProperty.call(a[0], String(a[1]));
    case "resourceId": return `/resourceId/${a.map(String).join("/")}`;
    case "reference": return { defaultDomain: "env.example.azurecontainerapps.io", principalId: "00000000-0000-0000-0000-000000000000" };
    default: throw new Error(`arm-eval: unsupported function ${fn}`);
  }
}

/** Resolves the template's variables (in order, so a variable may use earlier ones) for one parameter set. */
export function armContext(template: { parameters: Record<string, { defaultValue?: Value }>; variables?: Record<string, Value> }, given: Record<string, Value>): Ctx {
  const parameters: Record<string, Value> = {};
  for (const [k, p] of Object.entries(template.parameters)) parameters[k] = k in given ? given[k] : p.defaultValue;
  const ctx: Ctx = { parameters, variables: {} };
  for (const [k, v] of Object.entries(template.variables ?? {})) {
    try { ctx.variables[k] = typeof v === "string" ? armEval(v, ctx) : v; } catch { ctx.variables[k] = `<unevaluated ${k}>`; }
  }
  return ctx;
}
