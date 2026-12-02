import { CliError } from "../../errors.js";
import type { ResourceRecord } from "../../resource/core/client.js";
import { resolveNodeKind } from "../bpm-flow-graph/node-catalog.js";

export interface CoverageNode {
  id: string;
  name?: string;
  type?: string;
}

export interface CoverageEdge {
  id: string;
  sourceId: string;
  targetId: string;
  name?: string;
  sourceType?: string;
  expression?: string;
  logic?: string;
  isDefault: boolean;
  agree: boolean;
}

export interface CoverageScenario {
  id: string;
  name: string;
  targetEdgeId: string;
  business: Record<string, unknown>;
  manualSelectLines: string[];
  pathEdgeIds: string[];
}

export interface CoveragePlanIssue {
  code: string;
  message: string;
  edgeId?: string;
  expression?: string;
}

interface GraphModel {
  nodes: CoverageNode[];
  edges: CoverageEdge[];
  startNodeIds: string[];
}

interface CoveragePlan {
  graph: GraphModel;
  scenarios: CoverageScenario[];
  issues: CoveragePlanIssue[];
}

interface Constraint {
  expression: string;
  expected: boolean;
}

type Value =
  | { kind: "variable"; name: string }
  | { kind: "literal"; value: unknown };

type Expression =
  | { kind: "and"; left: Expression; right: Expression }
  | { kind: "or"; left: Expression; right: Expression }
  | { kind: "not"; value: Expression }
  | { kind: "compare"; operator: string; left: Value; right: Value }
  | { kind: "value"; value: Value };

/** Build one forecast scenario for every branch edge without inventing values
 * for expressions outside the documented comparison/boolean subset. */
export function planBranchCoverage(
  defJson: string,
  baseBusiness: Record<string, unknown>,
  baseManualSelectLines: string[]
): CoveragePlan {
  const graph = parseGraph(defJson);
  const issues: CoveragePlanIssue[] = [];
  const scenarios: CoverageScenario[] = [];
  const branchEdges = graph.edges.filter((edge) => isBranchEdge(graph, edge));
  for (const [index, edge] of branchEdges.entries()) {
    try {
      const path = findPathToEdge(graph, edge.id);
      if (!path) throw new Error("从开始节点无法到达该分支");
      const constraints: Constraint[] = [];
      const manualSelectLines = [...baseManualSelectLines];
      for (const pathEdge of path) {
        collectPathRequirement(graph, pathEdge, constraints, manualSelectLines);
      }
      const assignments = solveConstraints(constraints, baseBusiness);
      assertAssignable(baseBusiness, assignments);
      scenarios.push({
        id: `branch-${String(index + 1).padStart(3, "0")}`,
        name: edge.logic ?? edge.name ?? `分支 ${edge.id}`,
        targetEdgeId: edge.id,
        business: { ...baseBusiness, ...assignments },
        manualSelectLines: [...new Set(manualSelectLines)],
        pathEdgeIds: path.map((item) => item.id)
      });
    } catch (error) {
      issues.push({
        code: error instanceof CoverageExpressionError ? error.code : "BRANCH_SCENARIO_UNAVAILABLE",
        message: error instanceof Error ? error.message : String(error),
        edgeId: edge.id,
        ...(edge.expression ? { expression: edge.expression } : {})
      });
    }
  }
  return { graph, scenarios, issues };
}

function parseGraph(defJson: string): GraphModel {
  let root: unknown;
  try {
    root = JSON.parse(defJson) as unknown;
  } catch (error) {
    throw new CliError(`激活版本 defJson 不是有效 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(root) || !isRecord(root.process) || !isRecord(root.process.nodes)) {
    throw new CliError("激活版本 defJson 缺少 process.nodes 对象");
  }
  const nodes: CoverageNode[] = [];
  const edges: CoverageEdge[] = [];
  const startNodeIds: string[] = [];
  for (const [key, raw] of Object.entries(root.process.nodes)) {
    if (!isRecord(raw)) throw new CliError(`激活版本节点 ${key} 不是对象`);
    const id = text(raw.id) ?? key;
    const kind = resolveNodeKind(raw).kind ?? text(raw.nodeType) ?? text(raw.type);
    nodes.push({ id, ...(text(raw.name) ? { name: text(raw.name)! } : {}), ...(kind ? { type: kind } : {}) });
    if (kind === "StartEvent") startNodeIds.push(id);
    const targets = raw.target === undefined ? [] : raw.target;
    if (!Array.isArray(targets)) throw new CliError(`激活版本节点 ${id} 的 target 不是数组`);
    for (const rawTarget of targets) {
      if (!isRecord(rawTarget)) throw new CliError(`激活版本节点 ${id} 存在无效连线`);
      const edgeId = requiredText(rawTarget.id, `节点 ${id} 的连线缺少 ID`);
      const targetId = requiredText(rawTarget.targetId, `连线 ${edgeId} 缺少 targetId`);
      const uel = readUel(rawTarget.uel, edgeId);
      const expression = text(uel.groovyUel);
      edges.push({
        id: edgeId,
        sourceId: id,
        targetId,
        ...(kind ? { sourceType: kind } : {}),
        ...(text(rawTarget.name) ? { name: text(rawTarget.name)! } : {}),
        ...(expression ? { expression } : {}),
        ...(text(uel.logicUel) ? { logic: text(uel.logicUel)! } : text(uel.name) ? { logic: text(uel.name)! } : {}),
        isDefault: uel.isDefault === true,
        agree: uel.agree === true || expression?.replaceAll(" ", "") === "${approveResult==true}"
      });
    }
  }
  if (startNodeIds.length === 0) throw new CliError("激活版本缺少 StartEvent，无法分析分支覆盖");
  return { nodes, edges, startNodeIds };
}

function readUel(value: unknown, edgeId: string): ResourceRecord {
  if (value === undefined || value === null || value === "") return {};
  if (isRecord(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // Invalid JSON is rejected below as an unsupported UEL payload.
    }
  }
  throw new CliError(`连线 ${edgeId} 的 uel 格式无效`);
}

function isBranchEdge(graph: GraphModel, edge: CoverageEdge): boolean {
  const outgoing = graph.edges.filter((item) => item.sourceId === edge.sourceId);
  return outgoing.length > 1 && [
    "ExclusiveGateway",
    "ManualExclusiveGateway",
    "InclusiveGateway",
    "Approve",
    "CounterSign"
  ].includes(edge.sourceType ?? "");
}

function findPathToEdge(graph: GraphModel, targetEdgeId: string): CoverageEdge[] | undefined {
  const queue: Array<{ nodeId: string; path: CoverageEdge[] }> = graph.startNodeIds.map((nodeId) => ({
    nodeId,
    path: []
  }));
  const visited = new Set(graph.startNodeIds);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of graph.edges.filter((item) => item.sourceId === current.nodeId)) {
      const path = [...current.path, edge];
      if (edge.id === targetEdgeId) return path;
      if (!visited.has(edge.targetId)) {
        visited.add(edge.targetId);
        queue.push({ nodeId: edge.targetId, path });
      }
    }
  }
  return undefined;
}

function collectPathRequirement(
  graph: GraphModel,
  edge: CoverageEdge,
  constraints: Constraint[],
  manualSelectLines: string[]
): void {
  if (edge.sourceType === "ManualExclusiveGateway") {
    manualSelectLines.push(edge.id);
    return;
  }
  if (edge.sourceType === "Approve" || edge.sourceType === "CounterSign") {
    if (!edge.agree) throw new Error("预测服务固定走审批同意路径，拒绝路径需要服务端预测能力支持");
    return;
  }
  if (edge.sourceType === "InclusiveGateway") {
    if (edge.expression) constraints.push({ expression: edge.expression, expected: true });
    return;
  }
  if (edge.sourceType !== "ExclusiveGateway") return;
  const outgoing = graph.edges.filter((item) => item.sourceId === edge.sourceId);
  const targetIndex = outgoing.findIndex((item) => item.id === edge.id);
  for (const [index, sibling] of outgoing.entries()) {
    if (!sibling.expression) continue;
    if (edge.isDefault || index < targetIndex) {
      constraints.push({ expression: sibling.expression, expected: false });
    } else if (sibling.id === edge.id) {
      constraints.push({ expression: sibling.expression, expected: true });
    }
  }
}

class CoverageExpressionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function solveConstraints(
  constraints: Constraint[],
  baseBusiness: Record<string, unknown>
): Record<string, unknown> {
  let states: Array<Record<string, unknown>> = [{}];
  for (const constraint of constraints) {
    const expression = parseExpression(constraint.expression);
    const alternatives = assignmentsFor(expression, constraint.expected);
    const next: Array<Record<string, unknown>> = [];
    for (const state of states) {
      if (evaluateExpression(expression, { ...baseBusiness, ...state }) === constraint.expected) {
        next.push(state);
        continue;
      }
      for (const alternative of alternatives) {
        const merged = mergeAssignments(state, alternative);
        if (merged) next.push(merged);
      }
    }
    states = next.slice(0, 32);
    if (states.length === 0) {
      throw new CoverageExpressionError(
        "SCENARIO_CONSTRAINT_CONFLICT",
        `分支条件组合无法同时满足：${constraint.expression}（期望 ${constraint.expected}）`
      );
    }
  }
  return states[0] ?? {};
}

function assertAssignable(
  baseBusiness: Record<string, unknown>,
  assignments: Record<string, unknown>
): void {
  for (const field of ["orgId", "projectId", "id"]) {
    if (field in assignments && !Object.is(assignments[field], baseBusiness[field])) {
      throw new CoverageExpressionError(
        "PROTECTED_CONDITION_UNSUPPORTED",
        `${field} 由流程组织或真实单据提供，不能为覆盖分支自行构造`
      );
    }
  }
}

function evaluateExpression(
  expression: Expression,
  business: Record<string, unknown>
): boolean | undefined {
  if (expression.kind === "and" || expression.kind === "or") {
    const left = evaluateExpression(expression.left, business);
    const right = evaluateExpression(expression.right, business);
    if (expression.kind === "and") {
      if (left === false || right === false) return false;
      return left === true && right === true ? true : undefined;
    }
    if (left === true || right === true) return true;
    return left === false && right === false ? false : undefined;
  }
  if (expression.kind === "not") {
    const value = evaluateExpression(expression.value, business);
    return value === undefined ? undefined : !value;
  }
  if (expression.kind === "value") {
    const value = readValue(expression.value, business);
    return value.known ? Boolean(value.value) : undefined;
  }
  const left = readValue(expression.left, business);
  const right = readValue(expression.right, business);
  if (!left.known || !right.known) return undefined;
  if (expression.operator === "==") return left.value === right.value;
  if (expression.operator === "!=") return left.value !== right.value;
  if (typeof left.value !== "number" || typeof right.value !== "number") return undefined;
  if (expression.operator === ">") return left.value > right.value;
  if (expression.operator === ">=") return left.value >= right.value;
  if (expression.operator === "<") return left.value < right.value;
  return left.value <= right.value;
}

function readValue(
  value: Value,
  business: Record<string, unknown>
): { known: boolean; value?: unknown } {
  if (value.kind === "literal") return { known: true, value: value.value };
  return value.name in business
    ? { known: true, value: business[value.name] }
    : { known: false };
}

function assignmentsFor(expression: Expression, expected: boolean): Array<Record<string, unknown>> {
  if (expression.kind === "and") {
    if (expected) {
      return mergeAlternatives(
        assignmentsFor(expression.left, true),
        assignmentsFor(expression.right, true)
      );
    }
    return [
      ...assignmentsFor(expression.left, false),
      ...assignmentsFor(expression.right, false)
    ];
  }
  if (expression.kind === "or") {
    if (expected) {
      return [
        ...assignmentsFor(expression.left, true),
        ...assignmentsFor(expression.right, true)
      ];
    }
    return mergeAlternatives(
      assignmentsFor(expression.left, false),
      assignmentsFor(expression.right, false)
    );
  }
  if (expression.kind === "not") return assignmentsFor(expression.value, !expected);
  if (expression.kind === "value") {
    if (expression.value.kind === "variable") return [{ [expression.value.name]: expected }];
    return Boolean(expression.value.value) === expected ? [{}] : [];
  }
  return comparisonAssignments(expression.left, expression.right, expression.operator, expected);
}

function comparisonAssignments(
  left: Value,
  right: Value,
  operator: string,
  expected: boolean
): Array<Record<string, unknown>> {
  const actualOperator = expected ? operator : negateOperator(operator);
  if (left.kind === "variable" && right.kind === "literal") {
    return [{ [left.name]: comparisonValue(actualOperator, right.value) }];
  }
  if (left.kind === "literal" && right.kind === "variable") {
    return [{ [right.name]: comparisonValue(reverseOperator(actualOperator), left.value) }];
  }
  if (left.kind === "literal" && right.kind === "literal") {
    return compareLiterals(left.value, actualOperator, right.value) ? [{}] : [];
  }
  throw new CoverageExpressionError(
    "CONDITION_EXPRESSION_UNSUPPORTED",
    "暂不支持变量之间的条件比较，请提供该分支的测试参数"
  );
}

function comparisonValue(operator: string, literal: unknown): unknown {
  if (operator === "==") return literal;
  if (operator === "!=") {
    if (typeof literal === "boolean") return !literal;
    if (typeof literal === "number") return literal + 1;
    if (typeof literal === "string") return `${literal}__OTHER`;
    return "";
  }
  if (typeof literal !== "number" || !Number.isFinite(literal)) {
    throw new CoverageExpressionError(
      "CONDITION_VALUE_UNSUPPORTED",
      `运算符 ${operator} 目前只支持数字字面量，请提供该分支的测试参数`
    );
  }
  if (operator === ">") return literal + 1;
  if (operator === "<") return literal - 1;
  return literal;
}

function compareLiterals(left: unknown, operator: string, right: unknown): boolean {
  if (operator === "==") return left === right;
  if (operator === "!=") return left !== right;
  if (typeof left !== "number" || typeof right !== "number") {
    throw new CoverageExpressionError("CONDITION_VALUE_UNSUPPORTED", "字面量比较只支持数字大小关系");
  }
  if (operator === ">") return left > right;
  if (operator === ">=") return left >= right;
  if (operator === "<") return left < right;
  return left <= right;
}

function negateOperator(operator: string): string {
  return { "==": "!=", "!=": "==", ">": "<=", ">=": "<", "<": ">=", "<=": ">" }[operator] ??
    (() => { throw new CoverageExpressionError("CONDITION_EXPRESSION_UNSUPPORTED", `不支持的运算符 ${operator}`); })();
}

function reverseOperator(operator: string): string {
  return { ">": "<", ">=": "<=", "<": ">", "<=": ">=", "==": "==", "!=": "!=" }[operator] ?? operator;
}

function mergeAlternatives(
  left: Array<Record<string, unknown>>,
  right: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const merged: Array<Record<string, unknown>> = [];
  for (const leftValue of left) {
    for (const rightValue of right) {
      const value = mergeAssignments(leftValue, rightValue);
      if (value) merged.push(value);
    }
  }
  return merged.slice(0, 32);
}

function mergeAssignments(
  left: Record<string, unknown>,
  right: Record<string, unknown>
): Record<string, unknown> | undefined {
  const result = { ...left };
  for (const [key, value] of Object.entries(right)) {
    if (key in result && !Object.is(result[key], value)) return undefined;
    result[key] = value;
  }
  return result;
}

interface Token {
  kind: "identifier" | "literal" | "operator" | "left" | "right" | "end";
  text: string;
  value?: unknown;
}

function parseExpression(source: string): Expression {
  let value = source.trim();
  if ((value.startsWith("#{") || value.startsWith("${")) && value.endsWith("}")) {
    value = value.slice(2, -1);
  }
  const tokens = tokenize(value);
  let position = 0;
  const peek = () => tokens[position]!;
  const consume = () => tokens[position++]!;
  const expect = (kind: Token["kind"], textValue?: string) => {
    const token = consume();
    if (token.kind !== kind || (textValue !== undefined && token.text !== textValue)) {
      throw new CoverageExpressionError("CONDITION_EXPRESSION_UNSUPPORTED", `无法解析条件表达式：${source}`);
    }
  };
  const primary = (): Expression => {
    const token = consume();
    if (token.kind === "left") {
      const nested = orExpression();
      expect("right");
      return nested;
    }
    if (token.kind === "identifier") return { kind: "value", value: { kind: "variable", name: token.text } };
    if (token.kind === "literal") return { kind: "value", value: { kind: "literal", value: token.value } };
    throw new CoverageExpressionError("CONDITION_EXPRESSION_UNSUPPORTED", `无法解析条件表达式：${source}`);
  };
  const comparison = (): Expression => {
    const left = primary();
    if (peek().kind === "operator" && ["==", "!=", ">", ">=", "<", "<="].includes(peek().text)) {
      const operator = consume().text;
      const right = primary();
      if (left.kind !== "value" || right.kind !== "value") {
        throw new CoverageExpressionError("CONDITION_EXPRESSION_UNSUPPORTED", "比较操作数必须是字段或字面量");
      }
      return { kind: "compare", operator, left: left.value, right: right.value };
    }
    return left;
  };
  const unary = (): Expression => {
    if (peek().kind === "operator" && peek().text === "!") {
      consume();
      return { kind: "not", value: unary() };
    }
    return comparison();
  };
  const andExpression = (): Expression => {
    let left = unary();
    while (peek().kind === "operator" && peek().text === "&&") {
      consume();
      left = { kind: "and", left, right: unary() };
    }
    return left;
  };
  const orExpression = (): Expression => {
    let left = andExpression();
    while (peek().kind === "operator" && peek().text === "||") {
      consume();
      left = { kind: "or", left, right: andExpression() };
    }
    return left;
  };
  const result = orExpression();
  if (peek().kind !== "end") {
    throw new CoverageExpressionError("CONDITION_EXPRESSION_UNSUPPORTED", `暂不支持条件表达式：${source}`);
  }
  return result;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const rest = source.slice(index);
    const whitespace = /^\s+/.exec(rest);
    if (whitespace) {
      index += whitespace[0].length;
      continue;
    }
    const operator = /^(\&\&|\|\||==|!=|>=|<=|>|<|!)/.exec(rest);
    if (operator) {
      tokens.push({ kind: "operator", text: operator[0] });
      index += operator[0].length;
      continue;
    }
    if (rest.startsWith("(") || rest.startsWith(")")) {
      tokens.push({ kind: rest.startsWith("(") ? "left" : "right", text: rest[0]! });
      index += 1;
      continue;
    }
    const number = /^-?\d+(?:\.\d+)?/.exec(rest);
    if (number) {
      tokens.push({ kind: "literal", text: number[0], value: Number(number[0]) });
      index += number[0].length;
      continue;
    }
    const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
    if (identifier) {
      const textValue = identifier[0];
      if (textValue === "true" || textValue === "false") {
        tokens.push({ kind: "literal", text: textValue, value: textValue === "true" });
      } else if (textValue === "null") {
        tokens.push({ kind: "literal", text: textValue, value: null });
      } else {
        tokens.push({ kind: "identifier", text: textValue });
      }
      index += textValue.length;
      continue;
    }
    if (rest.startsWith("\"") || rest.startsWith("'")) {
      const quote = rest[0]!;
      let value = "";
      let escaped = false;
      let end = 1;
      for (; end < rest.length; end += 1) {
        const char = rest[end]!;
        if (escaped) {
          value += char === "n" ? "\n" : char === "t" ? "\t" : char;
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === quote) {
          break;
        } else {
          value += char;
        }
      }
      if (end >= rest.length || rest[end] !== quote) {
        throw new CoverageExpressionError("CONDITION_EXPRESSION_UNSUPPORTED", "条件字符串缺少结束引号");
      }
      tokens.push({ kind: "literal", text: rest.slice(0, end + 1), value });
      index += end + 1;
      continue;
    }
    throw new CoverageExpressionError("CONDITION_EXPRESSION_UNSUPPORTED", `暂不支持条件表达式：${source}`);
  }
  tokens.push({ kind: "end", text: "" });
  return tokens;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function requiredText(value: unknown, message: string): string {
  return text(value) ?? (() => { throw new CliError(message); })();
}

function isRecord(value: unknown): value is ResourceRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
