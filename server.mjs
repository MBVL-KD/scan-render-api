import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.SCAN_API_KEY || "";

let scanModule = null;

async function loadScan() {
  if (scanModule) return scanModule;

  const wasmPath = path.join(__dirname, "scan.wasm");
  console.log("[scan] __dirname =", __dirname);
  console.log("[scan] expecting wasm at =", wasmPath);
  console.log("[scan] wasm exists =", fs.existsSync(wasmPath));

  const imported = await import("./scan.js");
  const factory = imported.default || imported;

  scanModule = await factory({
    locateFile(file, prefix) {
      console.log("[scan] locateFile called with:", file, "prefix:", prefix);

      if (file.endsWith(".wasm")) {
        return wasmPath;
      }

      return file;
    },
  });

  console.log("[scan] loaded OK");
  return scanModule;
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/ai/move", async (req, res) => {
  try {
    const incomingKey = req.header("x-api-key") || "";
    if (!API_KEY || incomingKey !== API_KEY) {
      return res.status(401).json({ error: "unauthorized" });
    }

    const { fen, level, variant, thinkTime } = req.body || {};
    if (!fen || typeof fen !== "string") {
      return res.status(400).json({ error: "fen is required" });
    }

    const scan = await loadScan();

    const raw = scan.ccall(
      "scan_analyze_fen",
      "string",
      ["string"],
      [fen]
    );

    console.log("[scan] raw =", raw);

    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }

    if (parsed && typeof parsed === "object") {
      return res.json(parsed);
    }

    return res.json({
      bestMove: raw,
      depth: level ?? 5,
      eval: 0,
      pv: raw ? [raw] : [],
      variant: variant ?? "international",
      thinkTime: thinkTime ?? 0.6,
    });
  } catch (error) {
    console.error("scan_failed", error);
    return res.status(500).json({
      error: "scan_failed",
      details: error instanceof Error ? error.message : String(error),
    });
  }
});

app.listen(PORT, () => {
  console.log(`scan api listening on port ${PORT}`);
});
