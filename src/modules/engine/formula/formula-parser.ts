/**
 * 受限公式表达式解析器（递归下降）。
 * 语法：number | identifier | f(args) | (expr) | 一元负号 | + - * / ^（右结合）
 * 不支持赋值、字符串、属性访问、逗号运算符之外的任何结构——从语法层禁止任意代码。
 */

export type FormulaNode =
  | { kind: "number"; value: number }
  | { kind: "variable"; name: string }
  | { kind: "unary"; op: "-" | "+"; operand: FormulaNode }
  | { kind: "binary"; op: "+" | "-" | "*" | "/" | "^"; left: FormulaNode; right: FormulaNode }
  | { kind: "call"; name: string; args: FormulaNode[] };

export class FormulaParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormulaParseError";
  }
}

const FUNCTIONS = new Set(["min", "max", "clamp", "floor", "ceil", "abs", "round"]);

interface Token {
  type: "number" | "ident" | "op" | "lparen" | "rparen" | "comma";
  value: string;
  position: number;
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(input[i + 1] ?? ""))) {
      const match = /^[0-9]+(\.[0-9]+)?/.exec(input.slice(i));
      if (!match) throw new FormulaParseError(`无法解析数字，位置 ${i}`);
      tokens.push({ type: "number", value: match[0], position: i });
      i += match[0].length;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const match = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(input.slice(i));
      if (!match) throw new FormulaParseError(`无法解析标识符，位置 ${i}`);
      tokens.push({ type: "ident", value: match[0], position: i });
      i += match[0].length;
      continue;
    }
    if (ch === "(") tokens.push({ type: "lparen", value: ch, position: i });
    else if (ch === ")") tokens.push({ type: "rparen", value: ch, position: i });
    else if (ch === ",") tokens.push({ type: "comma", value: ch, position: i });
    else if ("+-*/^".includes(ch)) tokens.push({ type: "op", value: ch, position: i });
    else throw new FormulaParseError(`不允许的字符 "${ch}"，位置 ${i}`);
    i++;
  }
  return tokens;
}

class Parser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token {
    const token = this.tokens[this.pos];
    if (!token) throw new FormulaParseError("表达式意外结束");
    this.pos++;
    return token;
  }

  private expect(type: Token["type"], value?: string): Token {
    const token = this.next();
    if (token.type !== type || (value !== undefined && token.value !== value)) {
      throw new FormulaParseError(`期望 ${value ?? type}，得到 "${token.value}"（位置 ${token.position}）`);
    }
    return token;
  }

  parse(): FormulaNode {
    const node = this.parseExpr();
    if (this.peek()) {
      throw new FormulaParseError(`表达式末尾存在多余内容："${this.peek()!.value}"`);
    }
    return node;
  }

  private parseExpr(): FormulaNode {
    let left = this.parseTerm();
    while (this.peek()?.type === "op" && (this.peek()!.value === "+" || this.peek()!.value === "-")) {
      const op = this.next().value as "+" | "-";
      const right = this.parseTerm();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseTerm(): FormulaNode {
    let left = this.parseUnary();
    while (this.peek()?.type === "op" && (this.peek()!.value === "*" || this.peek()!.value === "/")) {
      const op = this.next().value as "*" | "/";
      const right = this.parseUnary();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseUnary(): FormulaNode {
    const token = this.peek();
    if (token?.type === "op" && (token.value === "-" || token.value === "+")) {
      this.next();
      const operand = this.parseUnary();
      return { kind: "unary", op: token.value as "-" | "+", operand };
    }
    return this.parsePower();
  }

  private parsePower(): FormulaNode {
    const base = this.parsePrimary();
    if (this.peek()?.type === "op" && this.peek()!.value === "^") {
      this.next();
      const exponent = this.parseUnary(); // 右结合
      return { kind: "binary", op: "^", left: base, right: exponent };
    }
    return base;
  }

  private parsePrimary(): FormulaNode {
    const token = this.next();
    if (token.type === "number") {
      return { kind: "number", value: Number(token.value) };
    }
    if (token.type === "lparen") {
      const node = this.parseExpr();
      this.expect("rparen");
      return node;
    }
    if (token.type === "ident") {
      if (this.peek()?.type === "lparen") {
        if (!FUNCTIONS.has(token.value)) {
          throw new FormulaParseError(`不允许的函数调用：${token.value}`);
        }
        this.next(); // consume "("
        const args: FormulaNode[] = [];
        if (this.peek()?.type !== "rparen") {
          args.push(this.parseExpr());
          while (this.peek()?.type === "comma") {
            this.next();
            args.push(this.parseExpr());
          }
        }
        this.expect("rparen");
        return { kind: "call", name: token.value, args };
      }
      return { kind: "variable", name: token.value };
    }
    throw new FormulaParseError(`意外的记号 "${token.value}"（位置 ${token.position}）`);
  }
}

export function parseFormula(input: string): FormulaNode {
  const tokens = tokenize(input);
  if (tokens.length === 0) throw new FormulaParseError("空表达式");
  return new Parser(tokens).parse();
}

/** 收集公式中引用的变量名（供校验与 Prompt 展示） */
export function collectVariables(node: FormulaNode): string[] {
  const names = new Set<string>();
  const walk = (n: FormulaNode): void => {
    switch (n.kind) {
      case "variable":
        names.add(n.name);
        break;
      case "unary":
        walk(n.operand);
        break;
      case "binary":
        walk(n.left);
        walk(n.right);
        break;
      case "call":
        n.args.forEach(walk);
        break;
      default:
        break;
    }
  };
  walk(node);
  return [...names];
}
