import {
  PrefixScan,
  Filter,
  Project,
  Limit,
  HashJoin,
  QueryOptimizer,
  type KeyValueStoreAdapter,
  type PlanNode,
  type Row,
  type TableCatalog,
  type OptimizationStep,
} from "./query.ts";

// =====================================================================
// 1. AST (Abstract Syntax Tree) Ορισμοί
// =====================================================================

export type ComparisonOp = "=" | "!=" | ">" | ">=" | "<" | "<=";

export interface WhereCondition {
  tableAlias?: string; // π.χ. "u" από "u.active = true"
  column: string; // π.χ. "active" ή "_key"
  op: ComparisonOp;
  value: string | number | boolean;
}

export interface SelectColumn {
  tableAlias?: string;
  column: string;
  alias?: string;
}

export interface JoinClause {
  table: string;
  alias: string;
  leftAlias: string;
  leftColumn: string;
  rightAlias: string;
  rightColumn: string;
}

export interface SelectAST {
  selectAll: boolean;
  columns: SelectColumn[];
  from: { table: string; alias: string };
  join?: JoinClause;
  where: WhereCondition[];
  limit?: number;
}

// =====================================================================
// 2. Recursive-Descent SQL Parser
// =====================================================================

function parseLiteral(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.toLowerCase() === "true") return true;
  if (trimmed.toLowerCase() === "false") return false;
  const num = Number(trimmed);
  if (!Number.isNaN(num)) return num;
  return trimmed;
}

function parseColRef(ref: string): { tableAlias?: string; column: string } {
  const parts = ref.trim().split(".");
  if (parts.length === 2) {
    return { tableAlias: parts[0], column: parts[1] };
  }
  return { column: parts[0] };
}

export function parseSQL(sql: string): SelectAST {
  // Καθαρισμός περιττών κενών και τελικού ';'
  const clean = sql.trim().replace(/;$/, "").replace(/\s+/g, " ");

  // Εξαγωγή βασικών clauses μέσω case-insensitive regex
  const mainRegex =
    /^SELECT\s+(.+?)\s+FROM\s+([a-zA-Z0-9_]+)(?:\s+(?:AS\s+)?([a-zA-Z0-9_]+))?(?:\s+JOIN\s+([a-zA-Z0-9_]+)(?:\s+(?:AS\s+)?([a-zA-Z0-9_]+))?\s+ON\s+([a-zA-Z0-9_.]+)\s*=\s*([a-zA-Z0-9_.]+))?(?:\s+WHERE\s+(.+?))?(?:\s+LIMIT\s+(\d+))?$/i;

  const match = clean.match(mainRegex);
  if (!match) {
    throw new Error(`Μη έγκυρη σύνταξη SQL: "${sql}"`);
  }

  const [
    ,
    selectRaw,
    fromTable,
    fromAliasRaw,
    joinTable,
    joinAliasRaw,
    onLeftRaw,
    onRightRaw,
    whereRaw,
    limitRaw,
  ] = match;

  // 1. SELECT columns
  const selectAll = selectRaw.trim() === "*";
  const columns: SelectColumn[] = selectAll
    ? []
    : selectRaw.split(",").map((part) => {
        const asMatch = part
          .trim()
          .match(/^([a-zA-Z0-9_.]+)(?:\s+AS\s+([a-zA-Z0-9_]+))?$/i);
        if (!asMatch) throw new Error(`Μη έγκυρη στήλη SELECT: "${part}"`);
        const ref = parseColRef(asMatch[1]);
        return { ...ref, alias: asMatch[2] };
      });

  const fromAlias = fromAliasRaw ?? fromTable;

  // 2. Προαιρετικό JOIN
  let join: JoinClause | undefined;
  if (joinTable) {
    const joinAlias = joinAliasRaw ?? joinTable;
    const leftRef = parseColRef(onLeftRaw);
    const rightRef = parseColRef(onRightRaw);
    join = {
      table: joinTable,
      alias: joinAlias,
      leftAlias: leftRef.tableAlias ?? fromAlias,
      leftColumn: leftRef.column,
      rightAlias: rightRef.tableAlias ?? joinAlias,
      rightColumn: rightRef.column,
    };
  }

  // 3. Προαιρετικό WHERE (διαχωρισμός με AND)
  const where: WhereCondition[] = [];
  if (whereRaw) {
    const parts = whereRaw.split(/\s+AND\s+/i);
    for (const condStr of parts) {
      const cMatch = condStr
        .trim()
        .match(/^([a-zA-Z0-9_.]+)\s*(=|!=|>=|<=|>|<)\s*(.+)$/);
      if (!cMatch) throw new Error(`Μη έγκυρη συνθήκη WHERE: "${condStr}"`);
      const ref = parseColRef(cMatch[1]);
      where.push({
        tableAlias: ref.tableAlias,
        column: ref.column,
        op: cMatch[2] as ComparisonOp,
        value: parseLiteral(cMatch[3]),
      });
    }
  }

  return {
    selectAll,
    columns,
    from: { table: fromTable, alias: fromAlias },
    join,
    where,
    limit: limitRaw ? Number(limitRaw) : undefined,
  };
}

// =====================================================================
// 3. Logical Planner & Physical Optimizer Integration
// =====================================================================

export interface TableSchema {
  store: KeyValueStoreAdapter;
  prefix: string; // π.χ. "users:"
  primaryKeyField?: string; // π.χ. "userId" (αν υπάρχει, WHERE userId = 3 -> exactKey "users:3")
}

export interface DatabaseCatalog {
  tables: Record<string, TableSchema>;
  rowCounts: Record<string, number>;
}

function buildPredicate(cond: WhereCondition): (row: Row) => boolean {
  return (row: Row) => {
    const actual = row[cond.column];
    const target = cond.value;
    switch (cond.op) {
      case "=":
        return actual === target;
      case "!=":
        return actual !== target;
      case ">":
        return Number(actual) > Number(target);
      case ">=":
        return Number(actual) >= Number(target);
      case "<":
        return Number(actual) < Number(target);
      case "<=":
        return Number(actual) <= Number(target);
    }
  };
}

export class SQLCompiler {
  /**
   * Μεταγλωττίζει ένα SQL string σε:
   * 1) AST
   * 2) Logical Plan (με Predicate Pushdown)
   * 3) Optimized Physical Plan (μέσω QueryOptimizer)
   */
  static compile(
    sql: string,
    dbCatalog: DatabaseCatalog,
  ): {
    ast: SelectAST;
    logicalPlan: PlanNode;
    optimizedPlan: PlanNode;
    appliedRules: OptimizationStep[];
  } {
    const ast = parseSQL(sql);

    const buildTableBranch = (
      tableName: string,
      alias: string,
      conditions: WhereCondition[],
    ): PlanNode => {
      const schema = dbCatalog.tables[tableName];
      if (!schema) throw new Error(`Άγνωστος πίνακας: "${tableName}"`);

      let node: PlanNode = new PrefixScan(
        tableName,
        schema.store,
        schema.prefix,
      );

      for (const cond of conditions) {
        const desc = `${alias}.${cond.column} ${cond.op} ${JSON.stringify(cond.value)}`;
        let exactKeyMatch: string | undefined;

        // Αν η συνθήκη είναι ισότητα πάνω στο "_key" ή στο δηλωμένο primaryKeyField
        if (cond.op === "=") {
          if (cond.column === "_key" && typeof cond.value === "string") {
            exactKeyMatch = cond.value;
          } else if (
            schema.primaryKeyField &&
            cond.column === schema.primaryKeyField
          ) {
            exactKeyMatch = `${schema.prefix}${cond.value}`;
          }
        }

        node = new Filter(node, desc, buildPredicate(cond), exactKeyMatch);
      }

      return node;
    };

    let plan: PlanNode;

    if (!ast.join) {
      // Μονός πίνακας
      plan = buildTableBranch(ast.from.table, ast.from.alias, ast.where);
    } else {
      // Predicate Pushdown: χωρίζουμε τις συνθήκες WHERE ανά πίνακα ΠΡΙΝ από το Join!
      const leftConds = ast.where.filter(
        (c) => !c.tableAlias || c.tableAlias === ast.from.alias,
      );
      const rightConds = ast.where.filter(
        (c) => c.tableAlias === ast.join!.alias,
      );

      const leftBranch = buildTableBranch(
        ast.from.table,
        ast.from.alias,
        leftConds,
      );
      const rightBranch = buildTableBranch(
        ast.join.table,
        ast.join.alias,
        rightConds,
      );

      // Ταξινόμηση των join keys ώστε buildKey -> from.alias και probeKey -> join.alias
      const buildKey =
        ast.join.leftAlias === ast.from.alias
          ? ast.join.leftColumn
          : ast.join.rightColumn;
      const probeKey =
        ast.join.rightAlias === ast.join.alias
          ? ast.join.rightColumn
          : ast.join.leftColumn;

      plan = new HashJoin(
        leftBranch,
        rightBranch,
        buildKey,
        probeKey,
        (lRow, rRow) => {
          // Διατηρούμε και qualified keys (π.χ. "u.name", "o.amount") για το Project
          const merged: Row = { ...lRow, ...rRow };
          for (const [k, v] of Object.entries(lRow))
            merged[`${ast.from.alias}.${k}`] = v;
          for (const [k, v] of Object.entries(rRow))
            merged[`${ast.join!.alias}.${k}`] = v;
          return merged;
        },
      );
    }

    // Projection (SELECT ...)
    if (!ast.selectAll) {
      const colDesc = ast.columns
        .map(
          (c) =>
            `${c.tableAlias ? c.tableAlias + "." : ""}${c.column}${c.alias ? " AS " + c.alias : ""}`,
        )
        .join(", ");

      plan = new Project(plan, colDesc, (row) => {
        const out: Row = {};
        for (const col of ast.columns) {
          const outName = col.alias ?? col.column;
          const qualifiedKey = col.tableAlias
            ? `${col.tableAlias}.${col.column}`
            : col.column;
          out[outName] =
            row[qualifiedKey] !== undefined
              ? row[qualifiedKey]
              : row[col.column];
        }
        return out;
      });
    }

    // LIMIT
    if (ast.limit !== undefined) {
      plan = new Limit(plan, ast.limit);
    }

    // Πέρασμα από τον Rule & Cost-Based QueryOptimizer!
    const tableCatalog: TableCatalog = { rowCounts: dbCatalog.rowCounts };
    const { optimizedPlan, appliedRules } = QueryOptimizer.optimize(
      plan,
      tableCatalog,
    );

    return { ast, logicalPlan: plan, optimizedPlan, appliedRules };
  }
}
