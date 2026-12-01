// Minimal Model Context Protocol server over HTTP.
// Mounted at POST /mcp. Authenticates via Bearer token (an api_keys row).
// Spec: https://modelcontextprotocol.io — JSON-RPC 2.0 request/response.
//
// Tools exposed to ChatGPT / Claude / any MCP client:
//   log_food          — log one item to today (or a given date & meal)
//   log_meal          — log several items at once (great for "photo of plate")
//   get_today         — totals + remaining macros for today (or given date)
//   get_entries       — list items logged on a date
//   delete_entry      — remove an entry by id
//   search_food       — query the built-in / USDA / OFF database
//   get_profile       — see current goals

const PROTOCOL_VERSION = "2025-06-18";

const MEALS = new Set(["breakfast", "lunch", "dinner", "snack"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const todayISO = () => {
  // Server-local ISO date. Clients can override with a date arg.
  const d = new Date();
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 10);
};

// ---------- tool definitions ----------
// Each tool = { name, description, inputSchema, handler(userId, args) -> result }
function toolDefs(sql, searchFoods) {
  return [
    {
      name: "log_food",
      description:
        "Log a single food item to the user's macro tracker. Use this when the user says 'log X' with one item. " +
        "Energy must be kcal (convert from kJ by dividing by 4.184). If meal_type is omitted, pick one based on the current time.",
      inputSchema: {
        type: "object",
        required: ["name", "calories"],
        properties: {
          name: { type: "string", description: "Food name, e.g. 'Grilled chicken breast'" },
          calories: { type: "number", description: "Total kcal for the portion being logged" },
          protein_g: { type: "number", default: 0 },
          carbs_g: { type: "number", default: 0 },
          fat_g: { type: "number", default: 0 },
          serving_desc: { type: "string", description: "e.g. '200g', '1 cup', '2 slices'" },
          brand: { type: "string" },
          meal_type: { type: "string", enum: ["breakfast", "lunch", "dinner", "snack"] },
          date: { type: "string", description: "YYYY-MM-DD. Defaults to today." },
        },
      },
      handler: async (userId, a) => {
        const date = a.date || todayISO();
        if (!DATE_RE.test(date)) throw new Error("date must be YYYY-MM-DD");
        const meal_type = a.meal_type || defaultMealForNow();
        if (!MEALS.has(meal_type)) throw new Error("meal_type must be breakfast/lunch/dinner/snack");
        if (!a.name || !Number.isFinite(+a.calories)) throw new Error("name and calories are required");
        const [row] = await sql`INSERT INTO entries (user_id, entry_date, meal_type, name, brand, serving_desc, quantity, calories, protein_g, carbs_g, fat_g, source)
          VALUES (${userId}, ${date}, ${meal_type}, ${String(a.name).slice(0, 200)}, ${a.brand || null}, ${a.serving_desc || null},
                  1, ${+a.calories}, ${+a.protein_g || 0}, ${+a.carbs_g || 0}, ${+a.fat_g || 0}, 'mcp')
          RETURNING id, name, calories, protein_g, carbs_g, fat_g, meal_type, entry_date::text AS date`;
        const totals = await dayTotals(sql, userId, date);
        return {
          logged: row,
          running_totals: totals,
          message: `Logged ${row.name} (${Math.round(row.calories)} kcal) to ${row.meal_type} on ${row.date}. Today so far: ${Math.round(totals.calories)} kcal.`,
        };
      },
    },
    {
      name: "log_meal",
      description:
        "Log several food items at once under one meal — ideal for 'photo of my plate' flows where you've already estimated each component's macros. " +
        "All items go to the same meal_type on the same date.",
      inputSchema: {
        type: "object",
        required: ["items"],
        properties: {
          items: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["name", "calories"],
              properties: {
                name: { type: "string" },
                calories: { type: "number" },
                protein_g: { type: "number", default: 0 },
                carbs_g: { type: "number", default: 0 },
                fat_g: { type: "number", default: 0 },
                serving_desc: { type: "string" },
                brand: { type: "string" },
              },
            },
          },
          meal_type: { type: "string", enum: ["breakfast", "lunch", "dinner", "snack"] },
          date: { type: "string", description: "YYYY-MM-DD. Defaults to today." },
        },
      },
      handler: async (userId, a) => {
        const date = a.date || todayISO();
        if (!DATE_RE.test(date)) throw new Error("date must be YYYY-MM-DD");
        const meal_type = a.meal_type || defaultMealForNow();
        if (!MEALS.has(meal_type)) throw new Error("meal_type must be breakfast/lunch/dinner/snack");
        if (!Array.isArray(a.items) || !a.items.length) throw new Error("items must be a non-empty array");
        const saved = [];
        for (const i of a.items) {
          if (!i?.name || !Number.isFinite(+i.calories)) continue;
          const [row] = await sql`INSERT INTO entries (user_id, entry_date, meal_type, name, brand, serving_desc, quantity, calories, protein_g, carbs_g, fat_g, source)
            VALUES (${userId}, ${date}, ${meal_type}, ${String(i.name).slice(0, 200)}, ${i.brand || null}, ${i.serving_desc || null},
                    1, ${+i.calories}, ${+i.protein_g || 0}, ${+i.carbs_g || 0}, ${+i.fat_g || 0}, 'mcp')
            RETURNING id, name, calories, protein_g, carbs_g, fat_g`;
          saved.push(row);
        }
        if (!saved.length) throw new Error("No valid items (need at least name + calories)");
        const totals = await dayTotals(sql, userId, date);
        const kcalSum = Math.round(saved.reduce((a, r) => a + +r.calories, 0));
        return {
          logged_count: saved.length,
          logged: saved,
          running_totals: totals,
          message: `Logged ${saved.length} item${saved.length !== 1 ? "s" : ""} (${kcalSum} kcal) to ${meal_type} on ${date}. Today so far: ${Math.round(totals.calories)} kcal.`,
        };
      },
    },
    {
      name: "get_today",
      description: "Get the user's totals, goals and remaining macros for today (or a given date). Use this before logging if the user asks 'how am I doing?'.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD. Defaults to today." },
        },
      },
      handler: async (userId, a) => {
        const date = a?.date || todayISO();
        if (!DATE_RE.test(date)) throw new Error("date must be YYYY-MM-DD");
        const totals = await dayTotals(sql, userId, date);
        const [p] = await sql`SELECT calorie_goal, protein_goal_g, carbs_goal_g, fat_goal_g, water_goal_ml FROM profiles WHERE user_id = ${userId}`;
        const [w] = await sql`SELECT COALESCE(ml,0)::int AS ml FROM water_log WHERE user_id = ${userId} AND log_date = ${date}`.then((r) => r.length ? r : [{ ml: 0 }]);
        return {
          date,
          totals,
          goals: p || null,
          remaining: p ? {
            calories: Math.round((p.calorie_goal || 0) - totals.calories),
            protein_g: Math.round((p.protein_goal_g || 0) - totals.protein_g),
            carbs_g: Math.round((p.carbs_goal_g || 0) - totals.carbs_g),
            fat_g: Math.round((p.fat_goal_g || 0) - totals.fat_g),
          } : null,
          water_ml: w.ml,
        };
      },
    },
    {
      name: "get_entries",
      description: "List every food item the user logged on a date (default: today). Each entry comes back with its id so you can delete it later.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD. Defaults to today." },
        },
      },
      handler: async (userId, a) => {
        const date = a?.date || todayISO();
        if (!DATE_RE.test(date)) throw new Error("date must be YYYY-MM-DD");
        const entries = await sql`SELECT id, meal_type, name, brand, serving_desc, calories, protein_g, carbs_g, fat_g, source, created_at
          FROM entries WHERE user_id = ${userId} AND entry_date = ${date} ORDER BY created_at`;
        return { date, entries };
      },
    },
    {
      name: "delete_entry",
      description: "Delete one food entry by id. Get the id from get_entries first.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "number" } },
      },
      handler: async (userId, a) => {
        if (!Number.isFinite(+a.id)) throw new Error("id required (number)");
        const rows = await sql`DELETE FROM entries WHERE id = ${+a.id} AND user_id = ${userId} RETURNING id, name`;
        if (!rows.length) throw new Error("Entry not found");
        return { deleted: rows[0], message: `Deleted "${rows[0].name}".` };
      },
    },
    {
      name: "search_food",
      description:
        "Search the built-in / USDA / OpenFoodFacts database for a food's standard nutrition. " +
        "Use this when the user asks something like 'how many calories in a banana' or to fetch exact macros before logging a packaged item.",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: { query: { type: "string" } },
      },
      handler: async (_userId, a) => {
        const q = String(a.query || "").trim();
        if (q.length < 2) throw new Error("query must be at least 2 characters");
        const { results } = await searchFoods(q);
        return { results: results.slice(0, 10) };
      },
    },
    {
      name: "get_profile",
      description: "Get the user's profile: display name, daily calorie/macro goals, weight.",
      inputSchema: { type: "object", properties: {} },
      handler: async (userId) => {
        const [p] = await sql`SELECT display_name, sex, height_cm, weight_kg, activity_level, goal_type,
          calorie_goal, protein_goal_g, carbs_goal_g, fat_goal_g, water_goal_ml, goal_weight_kg FROM profiles WHERE user_id = ${userId}`;
        return { profile: p || null };
      },
    },
  ];
}

// Server-side default meal when the client omits one.
function defaultMealForNow() {
  const h = new Date().getHours();
  if (h < 11) return "breakfast";
  if (h < 15) return "lunch";
  if (h < 17) return "snack";
  if (h < 21.5) return "dinner";
  return "snack";
}

async function dayTotals(sql, userId, date) {
  const [t] = await sql`SELECT COALESCE(SUM(calories),0)::float AS calories, COALESCE(SUM(protein_g),0)::float AS protein_g,
    COALESCE(SUM(carbs_g),0)::float AS carbs_g, COALESCE(SUM(fat_g),0)::float AS fat_g
    FROM entries WHERE user_id = ${userId} AND entry_date = ${date}`;
  return {
    calories: Math.round(t.calories),
    protein_g: Math.round(t.protein_g * 10) / 10,
    carbs_g: Math.round(t.carbs_g * 10) / 10,
    fat_g: Math.round(t.fat_g * 10) / 10,
  };
}

// ---------- JSON-RPC glue ----------
const jerr = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
const jok = (id, result) => ({ jsonrpc: "2.0", id, result });

export function mountMcp(app, { resolveUser, sql }) {
  // Lazy import to avoid a circular require at module load.
  let _searchFoods;
  async function getSearch() {
    if (!_searchFoods) _searchFoods = (await import("./food.js")).searchFoods;
    return _searchFoods;
  }

  // CORS preflight — some MCP clients probe the endpoint from a browser context.
  app.options("/mcp", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    res.setHeader("Access-Control-Max-Age", "86400");
    res.sendStatus(204);
  });

  // GET /mcp — useful as a browser sanity check. Returns a short descriptor.
  app.get("/mcp", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json({
      name: "macro-app",
      protocol: "mcp",
      version: PROTOCOL_VERSION,
      transport: "http",
      note: "POST JSON-RPC 2.0 requests here with Authorization: Bearer <api-key>.",
    });
  });

  app.post("/mcp", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");

    // If the request has no Authorization header at all, tell the client to start OAuth.
    // ChatGPT uses this WWW-Authenticate header to discover the resource-metadata URL,
    // from which it finds the authorization server and begins the flow.
    if (!req.headers.authorization) {
      const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
      const base = `${proto}://${req.headers.host}`;
      res.setHeader("WWW-Authenticate",
        `Bearer realm="macro", resource_metadata="${base}/.well-known/oauth-protected-resource"`);
      return res.status(401).json({
        jsonrpc: "2.0", id: null,
        error: { code: -32001, message: "Unauthorized — begin OAuth at " + base + "/.well-known/oauth-authorization-server" },
      });
    }

    const body = req.body;
    const isBatch = Array.isArray(body);
    const items = isBatch ? body : [body];

    const responses = [];
    for (const msg of items) {
      const r = await handleOne(msg).catch((e) => jerr(msg?.id, -32603, e.message || "Internal error"));
      if (r) responses.push(r);
    }

    // Notifications-only batch → 204
    if (!responses.length) return res.sendStatus(204);
    res.json(isBatch ? responses : responses[0]);

    async function handleOne(msg) {
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
        return jerr(msg?.id, -32600, "Invalid JSON-RPC request");
      }
      const { id, method, params } = msg;
      const isNotification = id === undefined;

      // Unauthenticated methods first
      if (method === "initialize") {
        return jok(id, {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: { name: "macro-app", version: "2.0.0" },
          capabilities: { tools: {} },
          instructions:
            "Macro tracker. Use log_food for single items, log_meal for multi-item meals (e.g. from a photo). " +
            "All energy values in kilocalories (convert kJ by dividing by 4.184). " +
            "Dates are YYYY-MM-DD and default to today in the server's timezone.",
        });
      }
      if (method === "ping") return jok(id, {});
      if (method?.startsWith("notifications/")) return null; // ignore client notifications

      // Everything else needs auth
      const userId = await resolveUser(req);
      if (!userId) return isNotification ? null : jerr(id, -32001, "Unauthorized — provide 'Authorization: Bearer <api-key>'");

      if (method === "tools/list") {
        const tools = toolDefs(sql, await getSearch()).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
        return jok(id, { tools });
      }

      if (method === "tools/call") {
        const name = params?.name;
        const args = params?.arguments || {};
        const tool = toolDefs(sql, await getSearch()).find((t) => t.name === name);
        if (!tool) return jerr(id, -32602, `Unknown tool: ${name}`);
        try {
          const result = await tool.handler(userId, args);
          return jok(id, {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
            isError: false,
          });
        } catch (e) {
          return jok(id, {
            content: [{ type: "text", text: `Error: ${e.message}` }],
            isError: true,
          });
        }
      }

      return isNotification ? null : jerr(id, -32601, `Method not found: ${method}`);
    }
  });
}
