#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = fileURLToPath(import.meta.resolve("arky-sdk")).replace(/\.js$/, ".d.ts");
const groups = new Set(["space", "content", "commerce", "notification", "support"]);
const optionTypes = new Set(["RequestOptions", "AdminRequestOptions", "StorefrontRequestOptions"]);

const program = ts.createProgram([entry], {
  strict: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022,
  skipLibCheck: true,
  noEmit: true,
  types: [],
});
const checker = program.getTypeChecker();
const source = program.getSourceFile(entry);
if (!source) throw new Error(`arky-sdk has no types at ${entry}`);
const exported = new Map(
  checker
    .getExportsOfModule(checker.getSymbolAtLocation(source))
    .map((symbol) => [symbol.name, symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol]),
);
const exportedNames = new Map([...exported].map(([name, symbol]) => [symbol, name]));

const models = {};
const modelSymbols = new Map();

function fromLibrary(symbol) {
  return symbol.declarations?.every((declaration) => program.isSourceFileDefaultLibrary(declaration.getSourceFile())) ?? true;
}

function modelName(type) {
  const alias = type.aliasSymbol;
  const interfaceSymbol =
    type.flags & ts.TypeFlags.Object && type.symbol && type.symbol.flags & ts.SymbolFlags.Interface ? type.symbol : undefined;
  const symbol = alias && !fromLibrary(alias) ? alias : interfaceSymbol;
  if (!symbol || fromLibrary(symbol)) return undefined;
  const base = exportedNames.get(symbol) ?? symbol.name;
  const passed = alias && symbol === alias ? type.aliasTypeArguments : checker.getTypeArguments(type);
  const name = passed?.length
    ? `${base}<${passed.map((argument) => modelName(argument) ?? checker.typeToString(argument)).join(", ")}>`
    : base;
  const known = modelSymbols.get(name);
  if (known && known !== symbol) throw new Error(`Two SDK types are named ${name}`);
  modelSymbols.set(name, symbol);
  return name;
}

function shapeOf(type) {
  const name = modelName(type);
  if (!name) return expand(type);
  if (!(name in models)) {
    models[name] = "any";
    models[name] = expand(type);
  }
  return { model: name };
}

function unionMembers(type) {
  const origin = type.origin;
  const members = origin && origin.flags & ts.TypeFlags.Union ? origin.types : type.types;
  return members.filter((member) => !(member.flags & ts.TypeFlags.Undefined));
}

function expandUnion(type) {
  const values = [];
  const cases = [];
  for (const member of unionMembers(type)) {
    if (member.flags & ts.TypeFlags.Union && !modelName(member)) {
      const inner = expandUnion(member);
      if (inner.values) values.push(...inner.values);
      else if (inner.cases) cases.push(...inner.cases);
      else cases.push(inner);
    } else if (member.isStringLiteral() || member.isNumberLiteral()) values.push(member.value);
    else if (member.flags & ts.TypeFlags.BooleanLiteral) values.push(checker.typeToString(member) === "true");
    else cases.push(shapeOf(member));
  }
  if (values.includes(true) && values.includes(false)) {
    cases.unshift("boolean");
    for (const value of [true, false]) values.splice(values.indexOf(value), 1);
  }
  if (values.length) cases.unshift({ values });
  return cases.length === 1 ? cases[0] : { cases };
}

function expand(type) {
  const { flags } = type;
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return "any";
  if (flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return "nothing";
  if (flags & ts.TypeFlags.Null) return "null";
  if (type.isStringLiteral() || type.isNumberLiteral()) return { values: [type.value] };
  if (flags & ts.TypeFlags.BooleanLiteral) return { values: [checker.typeToString(type) === "true"] };
  if (flags & ts.TypeFlags.Boolean) return "boolean";
  if (flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral | ts.TypeFlags.StringMapping)) return "string";
  if (flags & ts.TypeFlags.Number) return "number";
  if (type.isUnion()) return expandUnion(type);
  if (type.isIntersection()) {
    const primitive = type.types.find((part) => part.flags & (ts.TypeFlags.String | ts.TypeFlags.Number));
    if (primitive) return expand(primitive);
  }
  if (type.symbol && fromLibrary(type.symbol) && ["File", "Blob"].includes(type.symbol.name)) return "file";
  if (checker.isArrayType(type)) return { list: shapeOf(checker.getTypeArguments(type)[0]) };
  if (checker.isTupleType(type)) {
    const items = checker.getTypeArguments(type).map(shapeOf);
    return { list: items.length === 1 ? items[0] : { cases: items } };
  }
  if (type.getCallSignatures().length || (type.symbol && type.symbol.flags & ts.SymbolFlags.Interface && fromLibrary(type.symbol))) {
    return "function";
  }
  const properties = checker.getPropertiesOfType(type);
  const index = checker.getIndexInfosOfType(type)[0];
  if (index && !properties.length) return { map: shapeOf(index.type) };
  const fields = {};
  const optional = [];
  for (const property of properties) {
    const value = checker.getTypeOfSymbol(property);
    if (value.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Never)) continue;
    fields[property.name] = value.isUnion() && !modelName(value) ? expandUnion(value) : shapeOf(value);
    if (property.flags & ts.SymbolFlags.Optional) optional.push(property.name);
  }
  return optional.length ? { fields, optional } : { fields };
}

function parametersOf(signature) {
  const parameters = [];
  for (const parameter of signature.getParameters()) {
    const type = checker.getTypeOfSymbol(parameter);
    const declaration = parameter.valueDeclaration;
    const node = declaration && ts.isParameter(declaration) ? declaration : undefined;
    if (node?.dotDotDotToken && checker.isTupleType(type)) {
      checker.getTypeArguments(type).forEach((argument, position) => {
        parameters.push({
          name: type.target.labeledElementDeclarations?.[position]?.name?.getText() ?? `argument${position + 1}`,
          type: argument,
          optional: Boolean(type.target.elementFlags[position] & ts.ElementFlags.Optional),
        });
      });
    } else parameters.push({ name: parameter.name, type, optional: Boolean(node?.questionToken ?? node?.initializer) });
  }
  return parameters.filter(({ type }) => !isOptions(type));
}

function isOptions(type) {
  const members = type.isUnion() ? type.types : [type];
  return members.some((member) => {
    const symbol = member.aliasSymbol ?? member.symbol;
    return symbol !== undefined && optionTypes.has(exportedNames.get(symbol) ?? symbol.name);
  });
}

function resolved(shape) {
  let current = shape;
  while (current?.model) current = models[current.model];
  return current;
}

function isObject(shape) {
  const inner = resolved(shape);
  if (inner?.fields) return true;
  return Boolean(inner?.cases?.every(isObject));
}

function inputOf(signatures, path) {
  const inputs = signatures.map((signature) => {
    const parameters = parametersOf(signature);
    if (!parameters.length) return { fields: {} };
    const [first] = parameters;
    const shape = shapeOf(first.type);
    if (parameters.length === 1 && isObject(shape)) return shape;
    if (signatures.length > 1) throw new Error(`${path.join(".")} mixes named and positional arguments`);
    const optional = parameters.filter((parameter) => parameter.optional).map((parameter) => parameter.name);
    return {
      positions: parameters.map((parameter) => parameter.name),
      fields: Object.fromEntries(parameters.map((parameter) => [parameter.name, shapeOf(parameter.type)])),
      ...(optional.length ? { optional } : {}),
    };
  });
  if (inputs.length === 1) return inputs[0];
  return { cases: inputs };
}

function kebab(text) {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

const commands = [];

function collect(type, path) {
  for (const property of checker.getPropertiesOfType(type)) {
    if (!path.length && property.name === "carrier") continue;
    const member = checker.getTypeOfSymbol(property);
    const at = [...path, property.name];
    const signatures = member.getCallSignatures();
    if (signatures.length) {
      const answer = checker.getReturnTypeOfSignature(signatures[0]);
      if (answer.symbol?.name !== "Promise") continue;
      const { positions, ...input } = inputOf(signatures, at);
      const baseWords =
        at[0] === "space" && (at[1] === "grants" || at[1] === "plan")
          ? [`space-${at[1]}`, ...at.slice(2)]
          : at.length > 2 && groups.has(at[0])
            ? at.slice(1)
            : at;
      commands.push({
        words: baseWords.map(kebab),
        path: at,
        input,
        ...(positions ? { positions } : {}),
        answer: shapeOf(checker.getTypeArguments(answer)[0]),
      });
    } else if (member.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) collect(member, at);
  }
}

collect(checker.getDeclaredTypeOfSymbol(exported.get("ArkyClient")), []);

const taken = new Map();
for (const { words, path } of commands) {
  const command = words.join(" ");
  if (taken.has(command)) throw new Error(`${taken.get(command)} and ${path.join(".")} are both "arky ${command}"`);
  taken.set(command, path.join("."));
}

for (const [name, symbol] of exported) {
  if (!(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias))) continue;
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  if (symbol.declarations.some((declaration) => declaration.typeParameters?.length)) continue;
  if (name in models) continue;
  models[name] = "any";
  models[name] = expand(type);
}

function holdsFunction(shape) {
  return JSON.stringify(shape).includes('"function"');
}

const used = new Set();
function use(shape) {
  if (Array.isArray(shape)) return shape.forEach(use);
  if (shape === null || typeof shape !== "object") return;
  if (typeof shape.model === "string") {
    if (used.has(shape.model)) return;
    used.add(shape.model);
    use(models[shape.model]);
  } else Object.values(shape).forEach(use);
}
for (const command of commands) {
  use(command.input);
  use(command.answer);
}
for (const name of Object.keys(models)) if (!used.has(name) && holdsFunction(models[name])) delete models[name];

const target = resolve(root, "src/generated/sdk.ts");
mkdirSync(dirname(target), { recursive: true });
writeFileSync(
  target,
  `import type { Sdk } from "../shapes";\n\nexport const { commands, models }: Sdk = JSON.parse(${JSON.stringify(JSON.stringify({ commands, models }))});\n`,
);
console.log(`${commands.length} commands, ${Object.keys(models).length} models`);
