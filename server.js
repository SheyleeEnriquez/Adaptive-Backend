// server.js
const express = require("express");
const cors = require("cors");
const WebSocket = require("ws");
const bcrypt = require('bcryptjs'); 
const { pool } = require("./db");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

function calcularEdad(fechaNacimiento) {
  if (!fechaNacimiento) return 0;
  const hoy = new Date();
  const nacimiento = new Date(fechaNacimiento);
  let edad = hoy.getFullYear() - nacimiento.getFullYear();
  const mes = hoy.getMonth() - nacimiento.getMonth();
  if (mes < 0 || (mes === 0 && hoy.getDate() < nacimiento.getDate())) {
    edad--;
  }
  return edad;
}

// =========================================
// Servidor HTTP + WebSocket
// =========================================
const PORT = process.env.PORT || 4000;
const server = app.listen(PORT, () => {
  console.log(`✅ API running on port ${PORT}`);
});

const wss = new WebSocket.Server({ server });

wss.on("connection", (ws) => {
  console.log("🔌 Cliente WebSocket conectado.");
  ws.on("close", () => console.log("❌ Cliente WebSocket desconectado."));
});

function broadcast(messageObj) {
  const msg = JSON.stringify(messageObj);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

app.get("/", (req, res) => {
  res.json({ ok: true, message: "Backend de Cócteles funcionando 🚀" });
});

// =========================================
// 1. AUTH (LOGIN & REGISTER)
// =========================================

// REGISTRO DE USUARIO (MODIFICADO)
app.post("/api/auth/register", async (req, res) => {
  try {
    const {
      cognito_sub,
      email_institucional,
      password,
      nombre,
      fecha_nacimiento, // <--- CAMBIO: Recibimos fecha, no edad
      genero,
      ubicacion_domicilio,
      semestre_minimo,
      nrc
    } = req.body;

    // Validaciones básicas
    if (!email_institucional || !password || !nombre || !fecha_nacimiento) {
      return res
        .status(400)
        .json({ ok: false, error: "Faltan campos obligatorios (incluyendo fecha de nacimiento)" });
    }

    // Validación de edad en Backend (Seguridad)
    const edadCalculada = calcularEdad(fecha_nacimiento);
    if (edadCalculada < 18) {
        return res.status(400).json({ ok: false, error: "Debes ser mayor de 18 años para registrarte." });
    }

    // Encriptar la contraseña
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // ¿Ya existe?
    const existing = await pool.query(
      `SELECT id FROM users WHERE email_institucional = $1`,
      [email_institucional]
    );

    if (existing.rowCount > 0) {
      return res
        .status(409)
        .json({ ok: false, error: "Ya existe un usuario con ese correo" });
    }

    const rol = "CLIENTE";

    // INSERT MODIFICADO: Cambiamos 'edad' por 'fecha_nacimiento'
    const result = await pool.query(
      `
      INSERT INTO users (
        cognito_sub,
        email_institucional,
        password,
        rol,
        nombre,
        fecha_nacimiento, 
        genero,
        ubicacion_domicilio,
        semestre_minimo,
        nrc
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING id, email_institucional, rol, nombre, fecha_nacimiento
    `,
      [
        cognito_sub || null,
        email_institucional,
        hashedPassword,
        rol,
        nombre,
        fecha_nacimiento, // <--- Enviamos la fecha (YYYY-MM-DD)
        genero || null,
        ubicacion_domicilio || null,
        semestre_minimo || null,
        nrc || null
      ]
    );

    return res.status(201).json({
      ok: true,
      user: result.rows[0],
    });
  } catch (e) {
    console.error("❌ Error creando usuario:", e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});


// LOGIN (MODIFICADO)
app.post("/api/auth/login", async (req, res) => {
  try {
    const { email_institucional, password } = req.body;

    if (!email_institucional || !password) {
      return res
        .status(400)
        .json({ ok: false, error: "Debe enviar correo y contraseña" });
    }

    // CAMBIO: Seleccionamos fecha_nacimiento en lugar de edad
    const result = await pool.query(
      `
      SELECT id, email_institucional, password, rol, nombre, fecha_nacimiento
      FROM users
      WHERE email_institucional = $1
    `,
      [email_institucional]
    );

    if (result.rowCount === 0) {
      return res
        .status(401)
        .json({ ok: false, error: "Usuario no encontrado" });
    }

    const user = result.rows[0];

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res
        .status(401)
        .json({ ok: false, error: "Credenciales inválidas" });
    }

    const preferencesResult = await pool.query(
      `SELECT * FROM user_preferences WHERE user_id = $1`,
      [user.id]
    );
    const hasPreferences = preferencesResult.rowCount > 0;

    // CAMBIO: Calculamos la edad al vuelo para enviarla al frontend
    // Esto evita que rompas componentes que usan "user.edad"
    const edadVirtual = calcularEdad(user.fecha_nacimiento);

    return res.json({
      ok: true,
      user: {
        id: user.id,
        email_institucional: user.email_institucional,
        nombre: user.nombre,
        rol: user.rol,
        fecha_nacimiento: user.fecha_nacimiento, // Enviamos la fecha real
        edad: edadVirtual, // Enviamos la edad calculada
        hasPreferences,
      },
    });
  } catch (e) {
    console.error("❌ Error en login:", e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// =========================================
// 2. CÓCTELES
//   - Listado con filtros básicos
// =========================================
// Obtener cócteles filtrados
app.get("/api/cocktails", async (req, res) => {
  const { tipo_sabor, base_licor, precio_minimo, precio_maximo } = req.query;

  try {
    const result = await pool.query(
      `
      SELECT id, nombre, descripcion, tipo_sabor, base_licor,
             precio_referencial, image_url, es_activo
      FROM cocktails
      WHERE es_activo = TRUE
        AND ($1::text IS NULL OR tipo_sabor = $1::text)
        AND ($2::text IS NULL OR base_licor = $2::text)
        AND ($3::numeric IS NULL OR precio_referencial >= $3)
        AND ($4::numeric IS NULL OR precio_referencial <= $4)
      ORDER BY nombre
    `,
      [tipo_sabor || null, base_licor || null, precio_minimo || null, precio_maximo || null]
    );

    res.json({ ok: true, cocktails: result.rows });
  } catch (e) {
    console.error("❌ Error obteniendo cócteles:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});


// =========================================
// 3. PREFERENCIAS (ENCUESTA)
// =========================================
// --- POST /api/preferences  (tu implementación estaba bien, solo aseguramos RETURN parsing)
app.post("/api/preferences", async (req, res) => {
  try {
    const {
      user_id,
      gusto_acidos_o_cremosos,
      gusto_categoria_extra,
      precio_minimo,
      precio_maximo,
      ingredientes_favoritos, // array de strings
      base_licor_favorita,
      cocktail_favorito_id,
      otros_cocktails_ids, // array de IDs
    } = req.body;

    if (!user_id) {
      return res
        .status(400)
        .json({ ok: false, error: "user_id es obligatorio" });
    }

    const result = await pool.query(
      `
      INSERT INTO user_preferences (
        user_id,
        gusto_acidos_o_cremosos,
        gusto_categoria_extra,
        precio_minimo,
        precio_maximo,
        ingredientes_favoritos,
        base_licor_favorita,
        cocktail_favorito_id,
        otros_cocktails_ids
      )
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb)
      ON CONFLICT (user_id)
      DO UPDATE SET
        gusto_acidos_o_cremosos = EXCLUDED.gusto_acidos_o_cremosos,
        gusto_categoria_extra   = EXCLUDED.gusto_categoria_extra,
        precio_minimo           = EXCLUDED.precio_minimo,
        precio_maximo           = EXCLUDED.precio_maximo,
        ingredientes_favoritos  = EXCLUDED.ingredientes_favoritos,
        base_licor_favorita     = EXCLUDED.base_licor_favorita,
        cocktail_favorito_id    = EXCLUDED.cocktail_favorito_id,
        otros_cocktails_ids     = EXCLUDED.otros_cocktails_ids
      RETURNING *
    `,
      [
        user_id,
        gusto_acidos_o_cremosos || null,
        gusto_categoria_extra || null,
        precio_minimo || null,
        precio_maximo || null,
        ingredientes_favoritos
          ? JSON.stringify(ingredientes_favoritos)
          : null,
        base_licor_favorita || null,
        cocktail_favorito_id || null,
        otros_cocktails_ids ? JSON.stringify(otros_cocktails_ids) : null,
      ]
    );

    // Post-process: parse JSONB columns to JS arrays/objects before sending
    const prefs = result.rows[0];
    try {
      if (prefs.ingredientes_favoritos && typeof prefs.ingredientes_favoritos === 'string') {
        prefs.ingredientes_favoritos = JSON.parse(prefs.ingredientes_favoritos);
      }
    } catch (e) { /* ignore parse error */ }

    try {
      if (prefs.otros_cocktails_ids && typeof prefs.otros_cocktails_ids === 'string') {
        prefs.otros_cocktails_ids = JSON.parse(prefs.otros_cocktails_ids);
      }
    } catch (e) { /* ignore parse error */ }

    res.json({ ok: true, preferences: prefs });
  } catch (e) {
    console.error("❌ Error guardando preferencias:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});
// --- COPIA Y PEGA ESTO EN TU SERVER.JS ---
app.get("/api/preferences/:userId", async (req, res) => {
  // 1. IMPRIMIR LO QUE LLEGA
  console.log("📢 --- INICIO DEBUG ---");
  console.log("Ruta llamada con params:", req.params);
  console.log("Valor crudo de userId:", req.params.userId);

  try {
    const userId = parseInt(req.params.userId, 10);
    console.log("Valor convertido a Int:", userId); // ¿Dice NaN aquí?

    // Si es NaN, lanzamos error manual para no molestar a la BD
    if (isNaN(userId)) {
      console.log("❌ ERROR: El ID no es un número válido.");
      return res.status(400).json({ ok: false, error: "ID inválido (NaN)" });
    }

    const result = await pool.query(
      `SELECT * FROM user_preferences WHERE user_id = $1`,
      [userId]
    );

    console.log("✅ Consulta a BD exitosa. Filas:", result.rowCount);

    if (result.rowCount === 0) {
      return res.json({ ok: true, preferences: null });
    }
    
    // ... tu lógica de limpieza de JSON ...
    const prefs = result.rows[0];
    // (Aquí irían tus try/catch de JSON.parse que tenías antes)

    res.json({ ok: true, preferences: prefs });

  } catch (e) {
    console.error("❌ Error FATAL:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});


// =========================================
// 4. INTERACCIONES (HEATMAP)
//    - Guarda clics
//    - Genera mapa de calor
// =========================================// POST: Guardar interacción (Versión Corregida PostgreSQL)
// POST: Guardar interacción
app.post("/api/interactions", async (req, res) => {
  console.log("📥 === NUEVA INTERACCIÓN RECIBIDA ===");
  console.log("Body completo:", JSON.stringify(req.body, null, 2));

  try {
    const { x_pct, y_pct, productIndex, productId, type, scenario, user_id } = req.body;

    // Validaciones
    if (typeof x_pct !== "number" || typeof y_pct !== "number") {
      console.error("❌ x_pct o y_pct no son números:", { x_pct, y_pct });
      return res.status(400).json({ 
        ok: false, 
        error: "x_pct y y_pct deben ser números" 
      });
    }

    if (!scenario) {
      console.error("❌ Falta el campo scenario");
      return res.status(400).json({ 
        ok: false, 
        error: "scenario es obligatorio" 
      });
    }

    // ✅ CAMBIO CLAVE: Calculamos celdas solo para referencia, pero NO las usamos para agrupar
    const CELL_SIZE = 5;
    const xCell = Math.floor(x_pct / CELL_SIZE);
    const yCell = Math.floor(y_pct / CELL_SIZE);

    console.log("📊 Datos procesados:", {
      x_pct: x_pct.toFixed(2),
      y_pct: y_pct.toFixed(2),
      xCell,
      yCell,
      scenario,
      productIndex,
      productId,
      type,
      user_id
    });

    // ✅ SIEMPRE insertamos un nuevo registro (count = 1)
    // NO buscamos si existe, cada click es único
    console.log(`➕ Insertando nuevo click en (${x_pct.toFixed(2)}%, ${y_pct.toFixed(2)}%)...`);

    const insertedResult = await pool.query(
      `INSERT INTO interactions
        (scenario, x_pct, y_pct, x_cell, y_cell, count, product_index, product_id, type, user_id)
       VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9)
       RETURNING *`,
      [scenario, x_pct, y_pct, xCell, yCell, productIndex, productId, type, user_id]
    );

    const inserted = insertedResult.rows[0];
    console.log("✅ Nuevo click registrado:", {
      id: inserted.id,
      coords: `(${inserted.x_pct}%, ${inserted.y_pct}%)`,
      product: inserted.product_index,
      type: inserted.type
    });

    res.json({ ok: true, interaction: inserted, action: 'created' });

  } catch (error) {
    console.error("❌ ERROR EN BACKEND:", error);
    console.error("Stack trace:", error.stack);
    res.status(500).json({ 
      ok: false, 
      error: error.message,
      stack: error.stack 
    });
  }
});

app.get("/api/interactions/stats", async (req, res) => {
  try {
    const scenario = req.query.scenario ? parseInt(req.query.scenario, 10) : null;
    
    // Contamos cuántos clicks hay por celda
    const result = await pool.query(
      `
      SELECT 
        scenario,
        x_cell, 
        y_cell, 
        COUNT(*) as click_count,
        AVG(x_pct) as avg_x_pct,
        AVG(y_pct) as avg_y_pct,
        MIN(created_at) as first_click,
        MAX(created_at) as last_click,
        ARRAY_AGG(product_index) as products_clicked
      FROM interactions
      WHERE ($1::int IS NULL OR scenario = $1::int)
      GROUP BY scenario, x_cell, y_cell
      ORDER BY click_count DESC, scenario, x_cell, y_cell
      LIMIT 100
      `,
      [scenario]
    );

    console.log(`📊 Stats: ${result.rowCount} áreas con clicks`);

    res.json({
      ok: true,
      total_areas: result.rowCount,
      areas: result.rows,
      summary: {
        most_clicked: result.rows[0] || null,
        total_clicks: result.rows.reduce((sum, row) => sum + parseInt(row.click_count), 0)
      }
    });

  } catch (e) {
    console.error("❌ Error en stats endpoint:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});
// =========================================
// ENDPOINT ADICIONAL: Ver todas las interacciones (útil para debugging)
// =========================================
app.get("/api/interactions/debug", async (req, res) => {
  try {
    const scenario = req.query.scenario ? parseInt(req.query.scenario, 10) : null;
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : 100;
    
    // Traemos TODOS los clicks individuales
    const result = await pool.query(
      `SELECT id, scenario, x_cell, y_cell, 
              ROUND(x_pct::numeric, 2) as x_pct_rounded,
              ROUND(y_pct::numeric, 2) as y_pct_rounded,
              product_index, type, user_id,
              created_at, updated_at
       FROM interactions
       WHERE ($1::int IS NULL OR scenario = $1::int)
       ORDER BY created_at DESC
       LIMIT $2`,
      [scenario, limit]
    );

    console.log(`📊 Debug: ${result.rowCount} clicks encontrados (limit: ${limit})`);

    // Calcular estadísticas
    const totalClicks = result.rowCount;
    
    // Contar clicks por área (para encontrar el área más clickeada)
    const areaCounts = {};
    result.rows.forEach(row => {
      const key = `${row.x_cell},${row.y_cell}`;
      areaCounts[key] = (areaCounts[key] || 0) + 1;
    });

    const mostClickedArea = Object.entries(areaCounts)
      .map(([key, count]) => {
        const [x_cell, y_cell] = key.split(',').map(Number);
        return { x_cell, y_cell, click_count: count };
      })
      .sort((a, b) => b.click_count - a.click_count)[0] || null;

    res.json({
      ok: true,
      total: result.rowCount,
      interactions: result.rows,
      summary: {
        total_clicks: totalClicks,
        unique_scenarios: [...new Set(result.rows.map(r => r.scenario))],
        most_clicked: mostClickedArea,
        clicks_by_type: result.rows.reduce((acc, row) => {
          acc[row.type || 'unknown'] = (acc[row.type || 'unknown'] || 0) + 1;
          return acc;
        }, {})
      }
    });

  } catch (e) {
    console.error("❌ Error en debug endpoint:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// REEMPLAZA tu endpoint GET /api/heatmap con este:

// REEMPLAZA tu endpoint GET /api/heatmap con este:

app.get("/api/heatmap", async (req, res) => {
  console.log("🔥 === PETICIÓN HEATMAP ===");
  console.log("Query params:", req.query);

  const scenario = req.query.scenario ? parseInt(req.query.scenario, 10) : null;
  const mode = req.query.mode || "raw";

  console.log("📊 Parámetros:", { scenario, mode });

  try {
    // ✅ Traemos TODOS los clicks individuales
    const result = await pool.query(
      `
      SELECT 
        id,
        x_pct, 
        y_pct, 
        x_cell, 
        y_cell, 
        product_index, 
        scenario,
        type,
        created_at
      FROM interactions
      WHERE ($1::int IS NULL OR scenario = $1::int)
      ORDER BY created_at DESC
    `,
      [scenario]
    );

    console.log(`✅ Consulta exitosa: ${result.rowCount} clicks individuales encontrados`);

    const rows = result.rows;

    if (rows.length === 0) {
      console.log("⚠️ No hay clicks registrados");
      return res.json({ 
        ok: true, 
        scenario, 
        mode, 
        total: 0, 
        points: [],
        debug: {
          message: "No hay clicks registrados aún",
          timestamp: new Date().toISOString()
        }
      });
    }

    // MODO RAW: cada click es un punto individual con value=1
    if (mode === "raw") {
      const points = rows.map((ev) => ({
        x_pct: Number(ev.x_pct),
        y_pct: Number(ev.y_pct),
        value: 1, // Cada click individual tiene valor 1
        productIndex: ev.product_index ?? null,
        type: ev.type,
        timestamp: ev.created_at
      }));

      console.log("📤 Enviando", points.length, "clicks individuales en modo RAW");
      
      // Mostrar los últimos 5 clicks
      console.log("Últimos 5 clicks:", 
        points.slice(0, 5).map(p => ({ 
          x: p.x_pct.toFixed(2), 
          y: p.y_pct.toFixed(2),
          product: p.productIndex 
        }))
      );

      return res.json({ 
        ok: true, 
        scenario, 
        mode, 
        totalClicks: rows.length,
        points,
        debug: {
          timestamp: new Date().toISOString(),
          lastClick: rows[0]?.created_at
        }
      });
    }

    // MODO GRID: agregamos clicks en una cuadrícula para visualización
    const grid = Math.max(20, Math.min(300, parseInt(req.query.grid || "50")));
    const minCount = Math.max(0, parseInt(req.query.min || "0"));

    console.log(`📊 Modo GRID: creando cuadrícula de ${grid}x${grid}`);

    const bins = Array.from({ length: grid }, () => Array(grid).fill(0));

    // Contamos cuántos clicks caen en cada celda de la cuadrícula
    for (const ev of rows) {
      const x = Number(ev.x_pct) / 100; // Normalizar a 0-1
      const y = Number(ev.y_pct) / 100;
      
      if (Number.isNaN(x) || Number.isNaN(y)) {
        console.warn("⚠️ Coordenada NaN:", ev);
        continue;
      }

      const ix = Math.max(0, Math.min(grid - 1, Math.floor(x * grid)));
      const iy = Math.max(0, Math.min(grid - 1, Math.floor(y * grid)));
      bins[iy][ix] += 1; // Incrementamos el contador de esa celda
    }

    // Extraer puntos de la cuadrícula
    const points = [];
    let maxValue = 0;

    for (let iy = 0; iy < grid; iy++) {
      for (let ix = 0; ix < grid; ix++) {
        const v = bins[iy][ix];
        if (v > minCount) {
          points.push({
            x_pct: (ix + 0.5) / grid,
            y_pct: (iy + 0.5) / grid,
            value: v,
          });
          maxValue = Math.max(maxValue, v);
        }
      }
    }

    console.log("📤 Modo GRID:", {
      puntosEnGrid: points.length,
      maxClicksEnCelda: maxValue,
      totalClicks: rows.length
    });

    res.json({
      ok: true,
      scenario,
      mode,
      grid,
      totalClicks: rows.length,
      maxValue,
      points,
    });

  } catch (e) {
    console.error("❌ Error generando heatmap:", e);
    console.error("Stack:", e.stack);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 1. OBTENER TODAS LAS COMPRAS (Versión Corregida para PostgreSQL)
// GET: Todas las compras (línea ~500)
// GET: Todas las compras (línea ~500)
app.get('/api/purchases', async (req, res) => {
  try {
    const query = `
      SELECT 
        c.*,
        e.nombre as escenario_nombre
      FROM comprasrealizadas c
      LEFT JOIN escenario e ON c.scenario_id = e.id
      ORDER BY c.fecha_compra DESC
    `;
    
    const result = await pool.query(query); 

    const formattedResults = result.rows.map(row => {
      let parsedItems = [];
      try {
        parsedItems = JSON.parse(row.detalle_items);
      } catch (e) {
        console.error("Error parseando items de compra ID:", row.id);
      }

      return {
        ...row,
        detalle_items: parsedItems
      };
    });

    res.json({ ok: true, purchases: formattedResults });

  } catch (err) {
    console.error("❌ Error al obtener compras:", err);
    res.status(500).json({ ok: false, message: "Error en servidor" });
  }
});

// GET: Compras por usuario (línea ~520)
app.get('/api/purchases/user/:userId', async (req, res) => {
    const { userId } = req.params;
    
    const query = `
      SELECT 
        c.*,
        e.nombre as escenario_nombre
      FROM comprasrealizadas c
      LEFT JOIN escenario e ON c.scenario_id = e.id
      WHERE c.usuario_id = $1 
      ORDER BY c.fecha_compra DESC
    `;

    try {
        const result = await pool.query(query, [userId]);
        const rows = result.rows;

        const formattedResults = rows.map(row => {
            let parsedItems = [];
            try {
                parsedItems = JSON.parse(row.detalle_items);
            } catch (e) {
                console.error("Error parseando JSON:", e);
            }

            return {
                ...row,
                detalle_items: parsedItems
            };
        });

        res.json({ ok: true, purchases: formattedResults });

    } catch (err) {
        console.error("Error al obtener historial:", err);
        res.status(500).json({ ok: false, message: "Error en servidor" });
    }
});

app.get('/api/purchases/user/:userId', async (req, res) => {
    const { userId } = req.params;
    
    // CORRECCIÓN: Usamos $1 en lugar de ? para Postgres
    const query = 'SELECT * FROM comprasrealizadas WHERE usuario_id = $1 ORDER BY fecha_compra DESC';

    try {
        // CORRECCIÓN: Usamos await pool.query
        const result = await pool.query(query, [userId]);
        const rows = result.rows;

        const formattedResults = rows.map(row => {
            let parsedItems = [];
            try {
                parsedItems = JSON.parse(row.detalle_items);
            } catch (e) {
                console.error("Error parseando JSON:", e);
            }

            return {
                ...row,
                detalle_items: parsedItems
            };
        });

        res.json({ ok: true, purchases: formattedResults });

    } catch (err) {
        console.error("Error al obtener historial:", err);
        res.status(500).json({ ok: false, message: "Error en servidor" });
    }
});
// =========================================
// ENDPOINT CORREGIDO: GUARDAR COMPRA
// =========================================
app.post('/api/purchases', async (req, res) => {
    console.log("🛒 Intento de compra recibido:", req.body);

    const { userId, total, items, scenarioId } = req.body; // ⬅️ CAMBIO: scenarioId en lugar de scenario

    const userIdInt = parseInt(userId, 10);
    const totalFloat = parseFloat(total);
    const scenarioIdInt = parseInt(scenarioId, 10); // ⬅️ NUEVO

    // Validaciones
    if (isNaN(userIdInt)) {
        console.error("❌ Error: userId es NaN. Recibido:", userId);
        return res.status(400).json({ ok: false, message: "ID de usuario inválido." });
    }

    if (isNaN(scenarioIdInt) || scenarioIdInt < 1 || scenarioIdInt > 6) {
        console.error("❌ Error: scenarioId inválido. Recibido:", scenarioId);
        return res.status(400).json({ ok: false, message: "Escenario inválido (debe ser 1-6)." });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ ok: false, message: "La lista de items está vacía o es inválida." });
    }

    // Calcular cantidad total
    const cantidadTotal = items.reduce((acc, item) => {
        console.log("🔍 Item recibido:", item); 
        const valorRaw = item.quantity || item.cantidad || item.amount || item.qty;
        const qty = parseInt(valorRaw, 10);

        if (isNaN(qty)) {
            console.warn("⚠️ ALERTA: No se encontró una cantidad válida en este item:", item);
            return acc;
        }
        return acc + qty;
    }, 0);

    console.log("🔢 Cantidad Total Calculada:", cantidadTotal);

    if (isNaN(cantidadTotal)) {
        return res.status(400).json({ ok: false, message: "Error calculando la cantidad total de productos." });
    }

    const itemsJson = JSON.stringify(items);

    // ⬅️ QUERY ACTUALIZADA CON scenario_id
    const query = `
        INSERT INTO comprasrealizadas (usuario_id, monto_total, cantidad_productos, detalle_items, scenario_id)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id
    `;

    const values = [userIdInt, totalFloat, cantidadTotal, itemsJson, scenarioIdInt];

    try {
        const result = await pool.query(query, values);
        const newId = result.rows[0].id;

        console.log(`✅ Compra guardada - ID: ${newId}, Usuario: ${userIdInt}, Escenario: ${scenarioIdInt}`);
        res.json({ 
            ok: true, 
            message: "Compra registrada con éxito", 
            purchaseId: newId,
            scenarioId: scenarioIdInt 
        });

    } catch (err) {
        console.error("❌ Error al guardar compra en BD:", err);
        
        // Detectar error de foreign key
        if (err.code === '23503') {
            return res.status(400).json({ 
                ok: false, 
                message: `El escenario ${scenarioIdInt} no existe en la base de datos.` 
            });
        }
        
        res.status(500).json({ ok: false, message: "Error interno del servidor al guardar la compra." });
    }
});

app.get("/api/courses", async (req, res) => {
  try {
    // Consultamos la tabla 'curso'
    const result = await pool.query(
      `SELECT id, nrc, nombre, escenario_activo FROM curso ORDER BY nombre`
    );

    // MAPEO IMPORTANTE:
    // Convertimos las columnas de la BD (snake_case) a lo que espera React (camelCase)
    // nombre -> name
    // escenario_activo -> activeScenario
    const courses = result.rows.map(row => ({
      id: row.id,
      name: row.nombre,
      nrc: row.nrc,
      activeScenario: row.escenario_activo || 1 // Valor por defecto 1
    }));

    res.json({ ok: true, courses });
  } catch (e) {
    console.error("❌ Error obteniendo cursos:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST: Actualizar escenarios de los cursos
app.post("/api/courses/update", async (req, res) => {
  console.log("📥 Actualizando cursos...");
  
  const client = await pool.connect(); // Usamos cliente para transacción (opcional pero recomendado)
  
  try {
    const { courses } = req.body;

    if (!courses || !Array.isArray(courses)) {
      return res.status(400).json({ ok: false, message: "Formato inválido" });
    }

    await client.query('BEGIN'); // Iniciar transacción

    for (const course of courses) {
      // Validamos que venga el ID y el escenario
      if (course.id && course.activeScenario) {
        await client.query(
          `UPDATE curso SET escenario_activo = $1 WHERE id = $2`,
          [parseInt(course.activeScenario), parseInt(course.id)]
        );
      }
    }

    await client.query('COMMIT'); // Confirmar cambios
    console.log("✅ Cursos actualizados con éxito");
    
    res.json({ ok: true, message: "Configuración guardada correctamente" });

  } catch (e) {
    await client.query('ROLLBACK'); // Revertir si hay error
    console.error("❌ Error actualizando cursos:", e);
    res.status(500).json({ ok: false, error: "Error al guardar en base de datos" });
  } finally {
    client.release(); // Liberar cliente
  }
});


// GET: Obtener el escenario habilitado para un estudiante específico
app.get("/api/users/:userId/enrolled-scenario", async (req, res) => {
  try {
    const { userId } = req.params;
    const userIdInt = parseInt(userId, 10);

    if (isNaN(userIdInt)) {
      return res.status(400).json({ ok: false, message: "ID de usuario inválido" });
    }

    // CONSULTA CLAVE:
    // Unimos la tabla users con la tabla curso mediante el NRC.
    // Asumimos que la tabla 'users' tiene una columna 'nrc' (o 'curso_id').
    // Si tu tabla users usa 'curso_id', cambia "u.nrc = c.nrc" por "u.curso_id = c.id".
    const query = `
      SELECT c.escenario_activo, c.nombre as nombre_curso, c.nrc
      FROM users u
      JOIN curso c ON u.nrc = c.nrc 
      WHERE u.id = $1
    `;

    const result = await pool.query(query, [userIdInt]);

    if (result.rowCount === 0) {
      // Si el usuario no tiene curso asignado o no se encuentra, 
      // devolvemos escenario 1 por defecto (o puedes devolver null para bloquear todo).
      return res.json({ ok: true, activeScenario: 1, courseName: "Sin Asignar" });
    }

    const { escenario_activo, nombre_curso, nrc } = result.rows[0];

    res.json({ 
      ok: true, 
      activeScenario: escenario_activo || 1, 
      courseName: nombre_curso,
      nrc: nrc
    });

  } catch (e) {
    console.error("❌ Error obteniendo escenario del usuario:", e);
    // En caso de error (ej. columna nrc no existe), fallamos seguros al escenario 1
    res.status(500).json({ ok: false, error: e.message, activeScenario: 1 });
  }
});
// GET: Obtener usuarios de un NRC específico (para reportes)
app.get("/api/users/by-nrc/:nrc", async (req, res) => {
  try {
    const { nrc } = req.params;

    if (!nrc) {
      return res.status(400).json({ ok: false, message: "NRC es requerido" });
    }

    const result = await pool.query(
      `SELECT id, nombre as name, email_institucional as email, nrc
       FROM users
       WHERE nrc = $1 AND rol = 'CLIENTE'
       ORDER BY nombre`,
      [nrc]
    );

    res.json({ ok: true, users: result.rows });

  } catch (e) {
    console.error("❌ Error obteniendo usuarios por NRC:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});
// GET: Reporte de compras por usuario y escenario
// GET: Reporte de compras por usuario y escenario
app.get("/api/purchases/report", async (req, res) => {
  console.log("📊 Solicitud de reporte de compras:", req.query);
  
  try {
    const { userId, scenario } = req.query;
    const userIdInt = parseInt(userId, 10);
    const scenarioInt = parseInt(scenario, 10);

    if (isNaN(userIdInt)) {
      return res.status(400).json({ ok: false, message: "userId inválido" });
    }

    if (isNaN(scenarioInt)) {
      return res.status(400).json({ ok: false, message: "scenario inválido" });
    }

    // ⬅️ JOIN con tabla escenario para obtener info completa
    const result = await pool.query(
      `SELECT 
        c.id as compra_id,
        c.monto_total,
        c.cantidad_productos,
        c.detalle_items,
        c.fecha_compra,
        c.scenario_id,
        e.nombre as escenario_nombre,
        e.descripcion as escenario_descripcion
       FROM comprasrealizadas c
       INNER JOIN escenario e ON c.scenario_id = e.id
       WHERE c.usuario_id = $1 AND c.scenario_id = $2
       ORDER BY c.fecha_compra DESC`,
      [userIdInt, scenarioInt]
    );

    if (result.rowCount === 0) {
      return res.json({ 
        ok: true, 
        purchases: [],
        message: `No se encontraron compras para este usuario en el ${result.rows[0]?.escenario_nombre || 'escenario seleccionado'}`
      });
    }

    // Expandir cada compra en sus items individuales
    const purchaseDetails = [];

    for (const compra of result.rows) {
      let items = [];
      
      try {
        items = JSON.parse(compra.detalle_items);
      } catch (e) {
        console.error("Error parseando items de compra ID:", compra.compra_id);
        continue;
      }

      // Agregar cada item como una fila en el reporte
      items.forEach(item => {
        purchaseDetails.push({
          fecha: compra.fecha_compra,
          producto_nombre: item.name || item.nombre || 'Producto sin nombre',
          producto_id: item.id || null,
          cantidad: item.quantity || item.cantidad || 1,
          precio_unitario: item.price || item.precio || 0,
          total: (item.quantity || item.cantidad || 1) * (item.price || item.precio || 0),
          compra_id: compra.compra_id,
          scenario_id: compra.scenario_id,
          escenario_nombre: compra.escenario_nombre
        });
      });
    }

    console.log(`✅ Reporte generado: ${purchaseDetails.length} items del ${result.rows[0].escenario_nombre}`);

    res.json({ 
      ok: true, 
      purchases: purchaseDetails,
      escenario: {
        id: scenarioInt,
        nombre: result.rows[0].escenario_nombre,
        descripcion: result.rows[0].escenario_descripcion
      },
      totalItems: purchaseDetails.length,
      totalMonto: purchaseDetails.reduce((sum, p) => sum + parseFloat(p.total), 0).toFixed(2)
    });

  } catch (e) {
    console.error("❌ Error generando reporte de compras:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET: Obtener datos de heatmap para un usuario específico en un escenario
app.get("/api/heatmap/user", async (req, res) => {
  console.log("🔥 Solicitud de heatmap por usuario:", req.query);
  
  try {
    const { userId, scenario } = req.query;
    const userIdInt = parseInt(userId, 10);
    const scenarioInt = parseInt(scenario, 10);

    if (isNaN(userIdInt)) {
      return res.status(400).json({ ok: false, message: "userId inválido" });
    }

    if (isNaN(scenarioInt)) {
      return res.status(400).json({ ok: false, message: "scenario inválido" });
    }

    // Obtener todas las interacciones del usuario en ese escenario
    const result = await pool.query(
      `SELECT 
        id,
        x_pct, 
        y_pct, 
        x_cell, 
        y_cell, 
        product_index, 
        scenario,
        type,
        created_at
      FROM interactions
      WHERE user_id = $1 AND scenario = $2
      ORDER BY created_at DESC`,
      [userIdInt, scenarioInt]
    );

    console.log(`✅ Heatmap de usuario: ${result.rowCount} interacciones encontradas`);

    if (result.rowCount === 0) {
      return res.json({ 
        ok: true, 
        scenario: scenarioInt,
        userId: userIdInt,
        totalClicks: 0, 
        points: [] 
      });
    }

    // Convertir a formato para heatmap
    const points = result.rows.map((ev) => ({
      x_pct: Number(ev.x_pct),
      y_pct: Number(ev.y_pct),
      value: 1,
      productIndex: ev.product_index ?? null,
      type: ev.type,
      timestamp: ev.created_at
    }));

    res.json({ 
      ok: true, 
      scenario: scenarioInt,
      userId: userIdInt,
      totalClicks: result.rowCount,
      points,
      debug: {
        timestamp: new Date().toISOString(),
        lastClick: result.rows[0]?.created_at
      }
    });

  } catch (e) {
    console.error("❌ Error obteniendo heatmap de usuario:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET: Obtener lista de escenarios disponibles
app.get("/api/scenarios", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, nombre, descripcion FROM escenario ORDER BY id`
    );

    res.json({ 
      ok: true, 
      scenarios: result.rows 
    });

  } catch (e) {
    console.error("❌ Error obteniendo escenarios:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});