// Phase 1: deterministic, semantics-preserving unminify (no renaming).
//
//   bun unminify.js <file...>          rewrite files in place
//   bun unminify.js --check <file...>  dry run, report only
//
// Transforms:
//   !0 / !1                      -> true / false
//   void 0                       -> undefined   (when not shadowed)
//   if/else/loop single bodies   -> braced blocks
//   a(), b();                    -> a(); b();
//   return a(), b;               -> a(); return b;   (also throw, if-test)
//   a && b();  a || b();         -> if (a) { b(); }  if (!a) { b(); }
//   c ? a() : b();               -> if (c) { a(); } else { b(); }
//   let a = 1, b = 2;            -> let a = 1; let b = 2;
// Output is printed by @babel/generator, which reuses each literal's raw
// source text, so string escapes are byte-identical. Every file is reparsed
// and its string fingerprint compared before it is written.
import fs from "node:fs";
import * as t from "@babel/types";
import { parseFile, traverse, emit, stringFingerprint } from "./lib.js";

const STATEMENT_LIST = new Set(["body", "consequent"]); // Block/Program body, SwitchCase consequent

function inStatementList(path) {
  return Array.isArray(path.container) && STATEMENT_LIST.has(path.listKey);
}

function toBlock(node) {
  return t.isBlockStatement(node) ? node : t.blockStatement([node]);
}

const visitor = {
  UnaryExpression(path) {
    const { operator, argument } = path.node;
    if (operator === "!" && t.isNumericLiteral(argument) && (argument.value === 0 || argument.value === 1)) {
      path.replaceWith(t.booleanLiteral(argument.value === 0));
    } else if (operator === "void" && t.isNumericLiteral(argument, { value: 0 }) && !path.scope.getBinding("undefined")) {
      path.replaceWith(t.identifier("undefined"));
    }
  },
  IfStatement: {
    enter(path) {
      const n = path.node;
      if (!t.isBlockStatement(n.consequent)) n.consequent = toBlock(n.consequent);
      if (n.alternate && !t.isBlockStatement(n.alternate) && !t.isIfStatement(n.alternate)) n.alternate = toBlock(n.alternate);
    },
    exit(path) {
      const test = path.node.test;
      if (t.isSequenceExpression(test) && inStatementList(path)) {
        const exprs = test.expressions;
        path.node.test = exprs.at(-1);
        path.insertBefore(exprs.slice(0, -1).map((e) => t.expressionStatement(e)));
      }
    },
  },
  "ForStatement|ForInStatement|ForOfStatement|WhileStatement|DoWhileStatement"(path) {
    if (!t.isBlockStatement(path.node.body)) path.node.body = toBlock(path.node.body);
  },
  "ReturnStatement|ThrowStatement": {
    exit(path) {
      const arg = path.node.argument;
      if (t.isSequenceExpression(arg) && inStatementList(path)) {
        const exprs = arg.expressions;
        path.node.argument = exprs.at(-1);
        path.insertBefore(exprs.slice(0, -1).map((e) => t.expressionStatement(e)));
      }
    },
  },
  ExpressionStatement: {
    exit(path) {
      if (!inStatementList(path)) return;
      const e = path.node.expression;
      if (t.isSequenceExpression(e)) {
        path.replaceWithMultiple(e.expressions.map((x) => t.expressionStatement(x)));
      } else if (t.isLogicalExpression(e) && (e.operator === "&&" || e.operator === "||")) {
        const test = e.operator === "&&" ? e.left : t.unaryExpression("!", e.left);
        path.replaceWith(t.ifStatement(test, t.blockStatement([t.expressionStatement(e.right)])));
      } else if (t.isConditionalExpression(e)) {
        path.replaceWith(t.ifStatement(e.test,
          t.blockStatement([t.expressionStatement(e.consequent)]),
          t.blockStatement([t.expressionStatement(e.alternate)])));
      }
    },
  },
  VariableDeclaration: {
    exit(path) {
      const n = path.node;
      if (n.declarations.length < 2 || !inStatementList(path)) return;
      if (n.kind === "using" || n.kind === "await using") return;
      path.replaceWithMultiple(n.declarations.map((d) => t.variableDeclaration(n.kind, [d])));
    },
  },
};

export function unminify(code, file) {
  const ast = parseFile(code, file);
  const before = stringFingerprint(ast).filter((s) => !s.startsWith("n:"));
  traverse(ast, visitor);
  const out = emit(ast);
  // Verify: reparses, same string constants (numbers legitimately change: !0 -> true).
  const ast2 = parseFile(out, file);
  const after = stringFingerprint(ast2).filter((s) => !s.startsWith("n:"));
  if (before.length !== after.length || before.some((v, i) => v !== after[i])) {
    const i = before.findIndex((v, j) => v !== after[j]);
    throw new Error(`string fingerprint changed at #${i}: ${JSON.stringify(before[i])?.slice(0, 80)} -> ${JSON.stringify(after[i])?.slice(0, 80)}`);
  }
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args[0] === "--check";
  const files = check ? args.slice(1) : args;
  let failed = 0;
  for (const f of files) {
    try {
      const code = fs.readFileSync(f, "utf8");
      const out = unminify(code, f);
      if (!check) fs.writeFileSync(f, out);
    } catch (e) {
      failed++;
      console.error("FAIL", f, e.message.slice(0, 300));
    }
  }
  console.log(`unminify: ${files.length - failed}/${files.length} ok`);
  process.exit(failed ? 1 : 0);
}
