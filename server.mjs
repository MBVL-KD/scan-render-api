import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.SCAN_API_KEY || "";

let scanApi = null;

function mapVariantToScanVariant(variantId) {
  const v = String(variantId || "")
    .trim()
    .toLowerCase();

  switch (v) {
    case "international":
    case "normal":
      return "normal";

    case "brazilian":
    case "brazil":
      return "brazilian";

    case "frisian":
    case "frysk":
      return "frisian";

    case "killer":
      return "killer";

    case "breakthrough":
    case "bt":
      return "bt";

    case "losing":
    case "antidraughts":
    case "anti":
      return "losing";

    default:
      return null;
  }
}

function toFiniteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeRawOutput(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string");
}

function normalizePv(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string");
}

async function loadScanApi() {
  if (scanApi) return scanApi;

  const wasmPath = path.join(__dirname, "scan.wasm");
  console.log("[scan] __dirname =", __dirname);
  console.log("[scan] expecting wasm at =", wasmPath);
  console.log("[scan] wasm exists =", fs.existsSync(wasmPath));

  const imported = await import("./scan.js");
  const factory = imported.default || imported;

  const scan = await factory({
    noInitialRun: true,
    locateFile(file, prefix) {
      console.log("[scan] locateFile called with:", file, "prefix:", prefix);

      if (file.endsWith(".wasm")) {
        return wasmPath;
      }

      return file;
    },
    print: (text) => {
      console.log("[SCAN OUT]", text);
    },
    printErr: (text) => {
      console.error("[SCAN ERR]", text);
    },
  });

  scan.__lastStdout = [];
  scan.__lastStderr = [];

  const originalPrint = scan.print;
  const originalPrintErr = scan.printErr;

  scan.print = (text) => {
    scan.__lastStdout.push(String(text));
    console.log("[SCAN OUT]", text);
    if (typeof originalPrint === "function") {
      originalPrint(text);
    }
  };

  scan.printErr = (text) => {
    scan.__lastStderr.push(String(text));
    console.error("[SCAN ERR]", text);
    if (typeof originalPrintErr === "function") {
      originalPrintErr(text);
    }
  };

  const analyzeFen =
    typeof scan.cwrap === "function"
      ? scan.cwrap("scan_analyze_fen", "string", ["string", "string", "number", "number"])
      : null;

  if (!analyzeFen) {
    throw new Error("scan_analyze_fen is not available on this build.");
  }

  scanApi = {
    async analyze({ variant, fen, depth, multiPv, onProgress }) {
      if (Array.isArray(scan.__lastStdout)) scan.__lastStdout.length = 0;
      if (Array.isArray(scan.__lastStderr)) scan.__lastStderr.length = 0;

      const previousProgressCallback = globalThis.__scanProgressCallback;

      globalThis.__scanProgressCallback = (raw) => {
        try {
          const parsed = JSON.parse(raw);

          onProgress?.({
            type: parsed.type === "done" ? "done" : "info",
            liveMove: typeof parsed.liveMove === "string" ? parsed.liveMove : undefined,
            bestMove: typeof parsed.bestMove === "string" ? parsed.bestMove : undefined,
            ponder: typeof parsed.ponder === "string" ? parsed.ponder : undefined,
            evaluation: toFiniteNumber(parsed.evaluation),
            pv: normalizePv(parsed.pv),
            depth: typeof parsed.depth === "number" ? parsed.depth : undefined,
          });
        } catch (error) {
          console.warn("Bad scan progress payload", raw, error);
        }
      };

      let raw;
      try {
        raw = analyzeFen(variant, fen, depth, multiPv);
      } catch (error) {
        globalThis.__scanProgressCallback = previousProgressCallback;

        const extraLogs = [
          ...normalizeRawOutput(scan.__lastStdout),
          ...normalizeRawOutput(scan.__lastStderr),
        ];

        const suffix = extraLogs.length > 0 ? ` | logs: ${extraLogs.join(" | ")}` : "";

        throw new Error(
          `Bridge call failed: ${
            error instanceof Error
              ? error.message
              : typeof error === "string"
              ? error
              : JSON.stringify(error)
          }${suffix}`
        );
      }

      globalThis.__scanProgressCallback = previousProgressCallback;

      console.log("[scan] raw result =", raw);

      if (typeof raw !== "string" || raw.trim() === "") {
        throw new Error("scan_analyze_fen returned an empty response.");
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`Bridge returned invalid JSON: ${raw}`);
      }

      const mergedRawOutput = [
        ...normalizeRawOutput(parsed.rawOutput),
        ...normalizeRawOutput(scan.__lastStdout),
        ...normalizeRawOutput(scan.__lastStderr),
      ];

      if (!parsed.ok) {
        throw new Error(
          parsed.error
            ? `${parsed.error}${mergedRawOutput.length ? ` | logs: ${mergedRawOutput.join(" | ")}` : ""}`
            : `Unknown bridge error${mergedRawOutput.length ? ` | logs: ${mergedRawOutput.join(" | ")}` : ""}`
        );
      }

      return {
        liveMove: Array.isArray(parsed.pv) && parsed.pv[0] ? parsed.pv[0] : undefined,
        bestMove: typeof parsed.bestMove === "string" ? parsed.bestMove : undefined,
        ponderMove: typeof parsed.ponder === "string" ? parsed.ponder : undefined,
        evaluation: toFiniteNumber(parsed.evaluation),
        pv: normalizePv(parsed.pv),
        rawOutput: mergedRawOutput,
      };
    },
  };

  console.log("[scan] loaded OK");
  return scanApi;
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

    const { fen, variant, level, thinkTime, multiPv } = req.body || {};

    if (!fen || typeof fen !== "string") {
      return res.status(400).json({ error: "fen is required" });
    }

    const scanVariant = mapVariantToScanVariant(variant || "international");
    if (!scanVariant) {
      return res.status(400).json({
        error: "unsupported_variant",
        details: `Variant '${variant}' is not mapped to scan.`,
      });
    }

    const depth = Number.isFinite(level) ? Number(level) : 6;
    const actualMultiPv = Number.isFinite(multiPv) ? Number(multiPv) : 1;

    const api = await loadScanApi();

    let lastProgress = null;

    const result = await api.analyze({
      variant: scanVariant,
      fen,
      depth,
      multiPv: actualMultiPv,
      onProgress: (progress) => {
        lastProgress = progress;
      },
    });

    return res.json({
      ok: true,
      bestMove: result.bestMove,
      ponder: result.ponderMove,
      evaluation: result.evaluation,
      pv: result.pv ?? [],
      liveMove: result.liveMove,
      rawOutput: result.rawOutput ?? [],
      depth,
      multiPv: actualMultiPv,
      thinkTime: Number.isFinite(thinkTime) ? Number(thinkTime) : undefined,
      progress: lastProgress,
    });
  } catch (error) {
    console.error("scan_failed", error);
    return res.status(500).json({
      error: "scan_failed",
      details: error instanceof Error ? error.message : String(error),
    });
  }
});

app.listen(PORT, "0.0.0.0", async () => {
  console.log(`scan api listening on port ${PORT}`);

  try {
    await loadScanApi();
    console.log("[scan] preloaded OK");
  } catch (error) {
    console.error("[scan] preload failed", error);
  }
});
