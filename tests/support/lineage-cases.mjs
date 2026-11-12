/**
 * The cases that trip a SQL reader up, each with the tables it reads and writes as PostgreSQL folds their names: held
 * to the page's readers by tests/unit/page/domain/sql/lineage.test.js and to PostgreSQL's own plan by
 * tests/live/postgres/lineage-oracle.test.js, over the tables `LINEAGE_SCHEMA` makes.
 */

/** The tables the cases read, made empty in the oracle's database (and a schema of its own, `sales`). */
export const LINEAGE_SCHEMA = `CREATE TABLE orders (id int, cid int, v int); CREATE TABLE customers (id int, name text); CREATE TABLE products (id int, v int);
  CREATE TABLE items (id int); CREATE TABLE target (id int, v int); CREATE TABLE archive (id int, cid int, v int); CREATE TABLE "MixedCase" (id int);
  CREATE TABLE mixedcase (id int); CREATE SCHEMA sales; CREATE TABLE sales.orders (id int, cid int, v int)`;

/**
 * Each case: its text, what it reads and what it writes (a name's parts as PostgreSQL folds them, joined by "."), and
 * what it is about.
 * @type {{ about: string, sql: string, reads: string[], writes: string[] }[]}
 */
export const LINEAGE_CASES = [
  { about: "a CTE named like a table reads what its body reads, never the table", sql: "WITH orders AS (SELECT * FROM customers) SELECT * FROM orders", reads: ["customers"], writes: [] },
  { about: "a CTE in a subquery is in scope there only: the outer name is the table", sql: "SELECT * FROM orders, (WITH orders AS (SELECT 1 AS x) SELECT * FROM orders) x", reads: ["orders"], writes: [] },
  { about: "a CTE reading another", sql: "WITH a AS (SELECT * FROM orders), b AS (SELECT * FROM a JOIN products p ON true) SELECT * FROM b", reads: ["orders", "products"], writes: [] },
  { about: "a CTE nothing reads is never run", sql: "WITH unused AS (SELECT * FROM products) SELECT * FROM orders", reads: ["orders"], writes: [] },
  { about: "a CTE read only by a CTE nothing reads is never run either", sql: "WITH a AS (SELECT * FROM products), b AS (SELECT * FROM a) SELECT * FROM orders", reads: ["orders"], writes: [] },
  { about: "a self-join reads one table", sql: "SELECT * FROM orders a JOIN orders b ON a.id = b.id", reads: ["orders"], writes: [] },
  { about: "LATERAL in a FROM list", sql: "SELECT * FROM customers c, LATERAL (SELECT * FROM orders o WHERE o.cid = c.id) x", reads: ["customers", "orders"], writes: [] },
  { about: "CROSS JOIN LATERAL", sql: "SELECT * FROM customers c CROSS JOIN LATERAL (SELECT * FROM orders o WHERE o.cid = c.id LIMIT 1) x", reads: ["customers", "orders"], writes: [] },
  { about: "set operations", sql: "SELECT id FROM orders UNION SELECT id FROM customers INTERSECT SELECT id FROM products EXCEPT SELECT id FROM items", reads: ["orders", "customers", "products", "items"], writes: [] },
  { about: "INSERT … SELECT writes its target, reads its query's tables", sql: "INSERT INTO target SELECT id, v FROM orders WHERE cid IN (SELECT id FROM customers)", reads: ["orders", "customers"], writes: ["target"] },
  { about: "INSERT … VALUES reads nothing", sql: "INSERT INTO target (id, v) VALUES (1, 2)", reads: [], writes: ["target"] },
  { about: "INSERT … TABLE", sql: "INSERT INTO target TABLE products", reads: ["products"], writes: ["target"] },
  { about: "CREATE TABLE AS writes the table it makes", sql: "CREATE TABLE made AS SELECT o.id FROM orders o JOIN customers c ON c.id = o.cid", reads: ["orders", "customers"], writes: ["made"] },
  { about: "MERGE writes its target, reads its USING", sql: "MERGE INTO target t USING orders o ON t.id = o.id WHEN MATCHED THEN UPDATE SET v = o.v WHEN NOT MATCHED THEN INSERT VALUES (o.id, o.v)", reads: ["orders"], writes: ["target"] },
  { about: "MERGE using a subquery", sql: "MERGE INTO target t USING (SELECT * FROM orders WHERE v > (SELECT max(v) FROM products)) o ON t.id = o.id WHEN MATCHED THEN DELETE", reads: ["orders", "products"], writes: ["target"] },
  { about: "UPDATE … FROM", sql: "UPDATE target SET v = o.v FROM orders o WHERE o.id = target.id", reads: ["orders"], writes: ["target"] },
  { about: "DELETE … USING", sql: "DELETE FROM target USING customers c WHERE c.id = target.id", reads: ["customers"], writes: ["target"] },
  { about: "DELETE with a subquery", sql: "DELETE FROM target WHERE id IN (SELECT id FROM items)", reads: ["items"], writes: ["target"] },
  { about: "a data-modifying CTE always runs", sql: "WITH moved AS (DELETE FROM orders RETURNING *) INSERT INTO archive SELECT * FROM moved", reads: [], writes: ["orders", "archive"] },
  { about: "a quoted name is its case; an unquoted one folds", sql: 'SELECT * FROM "MixedCase" m JOIN MixedCase n ON m.id = n.id', reads: ["MixedCase", "mixedcase"], writes: [] },
  { about: "a quoted lower-case name is the unquoted one", sql: 'SELECT * FROM "orders" o, Customers', reads: ["orders", "customers"], writes: [] },
  { about: "names in strings, dollar quotes and comments are none", sql: "SELECT 'FROM orders' AS x, $$ JOIN products $$ AS y, E'it\\'s FROM items' AS z FROM customers -- JOIN products\n/* FROM items */", reads: ["customers"], writes: [] },
  { about: "a schema's table and the one the search_path finds", sql: "SELECT * FROM sales.orders s JOIN orders o ON o.id = s.id", reads: ["sales.orders", "orders"], writes: [] },
  { about: "subqueries in the select list, EXISTS and ANY", sql: "SELECT (SELECT max(v) FROM orders) AS m, EXISTS (SELECT 1 FROM items) AS e FROM customers WHERE id = ANY (SELECT id FROM products)", reads: ["orders", "items", "customers", "products"], writes: [] },
  { about: "a call's FROM and IS DISTINCT FROM name nothing", sql: "SELECT EXTRACT(year FROM now()), SUBSTRING(name FROM 2 FOR 3), TRIM(BOTH ' ' FROM name), POSITION('a' IN name), OVERLAY(name PLACING 'x' FROM 2) FROM customers WHERE id IS DISTINCT FROM 3", reads: ["customers"], writes: [] },
  { about: "a recursive CTE reads itself, never a table", sql: "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r, orders", reads: ["orders"], writes: [] },
  { about: "FROM ONLY", sql: "SELECT * FROM ONLY orders", reads: ["orders"], writes: [] },
  { about: "TABLE as a query", sql: "TABLE customers", reads: ["customers"], writes: [] },
  { about: "a table function reads no table", sql: "SELECT * FROM generate_series(1, 3) g JOIN orders o ON o.id = g", reads: ["orders"], writes: [] },
  { about: "a join in parentheses", sql: "SELECT * FROM (orders o JOIN customers c ON c.id = o.cid) JOIN products p ON p.id = o.id", reads: ["orders", "customers", "products"], writes: [] },
  { about: "a FROM list goes on after a join's USING", sql: "SELECT * FROM orders o LEFT JOIN customers c USING (id), products p", reads: ["orders", "customers", "products"], writes: [] },
  { about: "a FROM list goes on after a join's ON in parentheses", sql: "SELECT * FROM orders o JOIN customers c ON (c.id = o.cid), products p, items", reads: ["orders", "customers", "products", "items"], writes: [] },
  { about: "ALL and a subquery in ORDER BY", sql: "SELECT * FROM orders WHERE v > ALL (SELECT v FROM archive) ORDER BY (SELECT count(*) FROM items)", reads: ["orders", "archive", "items"], writes: [] },
  { about: "a window's FILTER", sql: "SELECT count(*) FILTER (WHERE v > 1) OVER (PARTITION BY cid) FROM orders", reads: ["orders"], writes: [] },
  { about: "FOR UPDATE", sql: "SELECT * FROM orders FOR UPDATE", reads: ["orders"], writes: [] },
  { about: "comma joins on lines of their own, with comment lines between", sql: "-- Commented out: an older version\nSELECT o.id\nFROM orders o,\n     -- the people\n     customers c,\n     products\nWHERE c.id = o.cid", reads: ["orders", "customers", "products"], writes: [] },
];
